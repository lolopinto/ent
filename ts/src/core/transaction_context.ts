import { AsyncLocalStorage } from "node:async_hooks";
import type { Builder } from "../action/action";
import type { Context, Data, Ent, ID } from "./base";
import type { assocEdgeLoader } from "./ent";
import type { Queryer } from "./db";
import type {
  ScopeValidator,
  ScopeValidationContext,
  TransactionScope,
} from "./transaction";

type Cache = NonNullable<Context["cache"]>;
interface Frame {
  state: TransactionAttempt;
  root?: ID;
  probe?: boolean;
  validating?: boolean;
}
const attempts = new AsyncLocalStorage<Frame>();

// A reader holds only this token, never the connection or a request cache.
// Replacing it retires every previous reader and mutation input at once.
export class ReadVersion {
  readonly fresh = new WeakSet<Data | Ent>();
  edgeLoader?: typeof assocEdgeLoader;
}

export function readVersion() {
  return getTransactionState()?.version;
}

export function assertReader(version: ReadVersion | undefined) {
  const state = getTransactionState();
  if (version !== state?.version) {
    const error = new Error(
      "readers and actions cannot cross transaction scopes; recreate them after each save or raw SQL call",
    );
    state?.fail(error);
    throw error;
  }
}

export function assertFresh(ent: Ent) {
  const state = getTransactionState();
  if (state && !state.version.fresh.has(ent)) {
    throw state.fail(
      new Error(
        "reload existingEnt inside the withTransactionScope callback after each write",
      ),
    );
  }
}

export function runActionExecution<T>(fn: () => Promise<T>): Promise<T> {
  const state = getTransactionState();
  return state ? state.track(fn()) : fn();
}

export function preparingAction() {
  return attempts.getStore()?.root !== undefined;
}

export function validationOnly() {
  return attempts.getStore()?.probe === true;
}

function getLocal<T>(
  values: Map<unknown, unknown>,
  key: unknown,
  create: () => T,
): T {
  if (!values.has(key)) {
    values.set(key, create());
  }
  return values.get(key) as T;
}

/** One reservation per attempt. Never put a client on the shared DB or viewer. */
export class TransactionAttempt {
  private active = true;
  private failure?: { error: unknown };
  private pending = new Set<Promise<unknown>>();
  executing = false;
  validating = false;
  readonly validators = new Set<ScopeValidator>();
  readonly executedBuilders = new WeakSet<Builder<Ent>>();
  readonly afterCommit: (() => Promise<void>)[] = [];
  private readonly locals = new Map<unknown, unknown>();
  private readonly reads = new Map<unknown, unknown>();
  readonly publications = new Map<unknown, () => void | Promise<void>>();
  readonly scope: TransactionScope;
  readonly framework: Queryer;
  readonly caches: Map<Cache, Cache> = new Map();
  version = new ReadVersion();
  root?: ID;

  invalidate() {
    this.reads.clear();
    this.version = new ReadVersion();
    for (const cache of this.caches.values()) {
      cache.clearCache();
    }
  }

  // Trigger children share one root. A standalone validation consumes its
  // graph, but releases the reservation so a fresh action can be saved.
  prepare<T>(id: ID, fn: () => Promise<T>, probe = false): Promise<T> {
    this.assertWritable();
    if (preparingAction()) {
      return this.track(fn());
    }
    if (this.executing || this.root !== undefined) {
      throw this.fail(new Error("prepare and save root actions sequentially"));
    }
    this.root = id;
    const work = attempts.run({ state: this, root: id, probe }, fn);
    if (!probe) {
      return this.track(work);
    }
    return this.track(
      work.finally(() => {
        this.root = undefined;
      }),
    );
  }

  constructor(
    client: Queryer,
    isolationLevel: TransactionScope["isolationLevel"],
    attempt: number,
  ) {
    const readOnly = isolationLevel === "repeatable read";
    const checkOwner = () => {
      if (getTransactionState() !== this) {
        throw new Error(
          "transaction scope cannot be used outside its callback",
        );
      }
      this.checkFailure();
    };
    const bind =
      (method: keyof Queryer, raw = false): Queryer["query"] =>
      (sql, values) => {
        checkOwner();
        if (this.validating) {
          if (raw || method === "exec") {
            throw this.fail(
              new Error(
                "use the validation context or Ent reads during scope validation",
              ),
            );
          }
          // Parse the read as a subquery and keep the statement boundary
          // explicit, including PostgreSQL simple-query mode.
          if (sql.includes(";")) {
            throw this.fail(
              new Error(
                "pass a single read query without semicolons during scope validation",
              ),
            );
          }
          sql = `SELECT * FROM (
${sql}
) AS ent_validation`;
        }
        const version = this.version;
        return this.track(
          client[method](sql, values).then((result) => {
            // Public SQL can mutate data or acquire a lock. Framework reads
            // preserve the version; the executor invalidates once per graph.
            if (raw && !readOnly) {
              this.invalidate();
            } else {
              assertReader(version);
            }
            // pg returns an array of results for a batch. Bun SQL nests
            // the result sets in rows. A later statement can invalidate any
            // earlier row, even when the last statement returns no rows.
            let rows = Array.isArray(result)
              ? result.map((statement) => statement.rows)
              : result.rows;
            if (Array.isArray(rows[0])) {
              rows = readOnly ? rows.flat() : rows[rows.length - 1];
            }
            for (const row of rows) {
              this.version.fresh.add(row);
            }
            return result;
          }),
        );
      };
    this.framework = {
      query: bind("query"),
      queryAll: bind("queryAll"),
      exec: bind("exec"),
    };
    this.scope = Object.freeze({
      attempt,
      isolationLevel,
      readOnly,
      local: <T>(key: unknown, create: () => T) => {
        checkOwner();
        return this.validating ? create() : getLocal(this.locals, key, create);
      },
      readLocal: <T>(key: unknown, create: () => T) => {
        checkOwner();
        return this.validating ? create() : getLocal(this.reads, key, create);
      },
      afterCommit: (key: unknown, callback: () => void | Promise<void>) => {
        checkOwner();
        this.assertCallback();
        this.publications.set(key, callback);
      },
      query: bind("query", true),
      queryAll: bind("queryAll", true),
      exec: bind("exec", true),
    });
  }

  private assertCallback() {
    if (this.validating) {
      throw this.fail(
        new Error("cannot join or register callbacks during scope validation"),
      );
    }
  }

  join<T>(fn: (scope: TransactionScope) => Promise<T>) {
    this.checkFailure();
    this.assertCallback();
    // A read-only helper may report an expected lookup failure to its caller.
    // Track the work for draining. SQL errors are always fatal in their own
    // right, and a joined writer may already have made provisional changes.
    const work = (async () => fn(this.scope))();
    if (this.scope.readOnly) {
      this.track(
        work.then(
          () => undefined,
          () => undefined,
        ),
      );
      return work;
    }
    return this.track(work);
  }

  run<T>(fn: (scope: TransactionScope) => Promise<T>) {
    return attempts.run({ state: this }, fn, this.scope);
  }

  assertWritable() {
    if (this.scope.readOnly) {
      throw this.fail(
        new Error("cannot prepare or save actions in a read snapshot"),
      );
    }
    if (this.validating) {
      throw this.fail(
        new Error("cannot prepare or save actions during scope validation"),
      );
    }
  }

  async validate(prepareReads: () => Promise<void>) {
    this.validating = true;
    await prepareReads();
    this.invalidate();
    const context: ScopeValidationContext = Object.freeze({
      attempt: this.scope.attempt,
      isolationLevel: this.scope.isolationLevel,
      query: this.framework.query,
    });
    await attempts.run({ state: this, validating: true }, async () => {
      for (const action of this.validators) {
        await action.validateBeforeCommit!(context);
        this.checkComplete();
      }
    });
  }

  assertActive() {
    if (!this.active) {
      throw new Error(
        "transaction scope is closed; await all work inside withTransactionScope",
      );
    }
  }

  fail(error: unknown) {
    this.failure ??= { error };
    return this.failure.error;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    // Observe failures even when a caller catches the rejection or forgets to await it.
    void work.then(
      () => this.pending.delete(work),
      (error) => {
        this.fail(error);
        this.pending.delete(work);
      },
    );
    return work;
  }

  private checkFailure() {
    if (this.failure) {
      throw this.failure.error;
    }
  }

  checkComplete() {
    this.checkFailure();
    if (this.pending.size) {
      throw new Error(
        this.validating
          ? "await all reads during scope validation"
          : "await all queries and actions inside withTransactionScope",
      );
    }
  }

  close() {
    this.active = false;
    this.locals.clear();
    this.reads.clear();
    this.publications.clear();
    this.afterCommit.length = 0;
    this.caches.clear();
    this.validators.clear();
    return Promise.allSettled(this.pending);
  }
}

export function getTransactionState(): TransactionAttempt | undefined {
  const frame = attempts.getStore();
  const state = frame?.state;
  state?.assertActive();
  if (state?.validating && !frame?.validating) {
    throw state.fail(
      new Error("transaction callback is closed during scope validation"),
    );
  }
  return state;
}
