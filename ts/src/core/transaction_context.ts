import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, Data, Ent, ID } from "./base";
import type { assocEdgeLoader } from "./ent";
import type { Client, Queryer } from "./db";
import type { TransactionScope } from "./transaction";

type Cache = NonNullable<Context["cache"]>;
interface Frame {
  state: TransactionAttempt;
  root?: ID;
  probe?: boolean;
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
  readonly written = new WeakSet<object>();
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
    client: Client,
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
            for (const statement of Array.isArray(result) ? result : [result]) {
              for (const row of statement.rows) {
                this.version.fresh.add(row);
              }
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
        return getLocal(this.locals, key, create);
      },
      readLocal: <T>(key: unknown, create: () => T) => {
        checkOwner();
        return getLocal(this.reads, key, create);
      },
      afterCommit: (key: unknown, callback: () => void | Promise<void>) => {
        checkOwner();
        this.publications.set(key, callback);
      },
      query: bind("query", true),
      queryAll: bind("queryAll", true),
      exec: bind("exec", true),
    });
  }

  join<T>(fn: (scope: TransactionScope) => Promise<T>) {
    this.checkFailure();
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
        "await all queries and actions inside withTransactionScope",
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
    return Promise.allSettled(this.pending);
  }
}

export function getTransactionState(): TransactionAttempt | undefined {
  const state = attempts.getStore()?.state;
  state?.assertActive();
  return state;
}
