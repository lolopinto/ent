import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, Queryer } from "./db";
import type { TransactionScope } from "./transaction";

const attempts = new AsyncLocalStorage<TransactionAttempt>();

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
  readonly afterCommit: (() => Promise<void>)[] = [];
  private readonly locals = new Map<unknown, unknown>();
  private readonly reads = new Map<unknown, unknown>();
  readonly publications = new Map<unknown, () => void | Promise<void>>();
  readonly scope: TransactionScope;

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
      (method: keyof Queryer): Queryer["query"] =>
      (sql, values) => {
        checkOwner();
        return this.track(
          client[method](sql, values).then((result) => {
            if (!readOnly) {
              this.reads.clear();
            }
            return result;
          }),
        );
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
      query: bind("query"),
      queryAll: bind("queryAll"),
      exec: bind("exec"),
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
    return attempts.run(this, fn, this.scope);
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
    return Promise.allSettled(this.pending);
  }
}

export function getTransactionState(): TransactionAttempt | undefined {
  const state = attempts.getStore();
  state?.assertActive();
  return state;
}
