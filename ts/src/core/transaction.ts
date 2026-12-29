import DB, { Dialect, getSQLState, type Queryer } from "./db";
import { log } from "./logger";
import { getTransactionState, TransactionAttempt } from "./transaction_context";

export interface TransactionOptions {
  /** Defaults to serializable. Coordinate all writers when using explicit locks. */
  isolationLevel?: "serializable" | "read committed";
  /** Additional attempts on serialization failures or deadlocks. Defaults to zero. */
  maxRetries?: number;
  /** Participate in a compatible caller's transaction. Only the owner retries. */
  join?: boolean;
}

export interface TransactionScope extends Queryer {
  readonly isolationLevel:
    | NonNullable<TransactionOptions["isolationLevel"]>
    | "repeatable read";
  readonly readOnly: boolean;
  /** Shared for the lifetime of this attempt, including joined helpers. */
  local<T>(key: unknown, create: () => T): T;
  /** Like local, but invalidated by saves and raw SQL in write scopes. */
  readLocal<T>(key: unknown, create: () => T): T;
  /** The last callback for each key runs after commit and connection release. */
  afterCommit(key: unknown, callback: () => void | Promise<void>): void;
  /** Zero-based. Rebuild all reads and actions on every attempt. */
  readonly attempt: number;
}

export function getTransactionScope(): TransactionScope | undefined {
  return getTransactionState()?.scope;
}

/** A final check may read the completed graph, never extend it. */
export type ScopeValidationContext = Pick<
  TransactionScope,
  "attempt" | "isolationLevel" | "query"
>;

export interface ScopeValidator {
  validateBeforeCommit?(context: ScopeValidationContext): void | Promise<void>;
}

/** Reserve one PostgreSQL connection before the callback's first read. */
export async function withTransactionScope<T>(
  callback: (scope: TransactionScope) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const isolation = options.isolationLevel ?? "serializable";
  if (isolation !== "serializable" && isolation !== "read committed") {
    throw new Error(`unsupported transaction isolation level: ${isolation}`);
  }
  const maxRetries = options.maxRetries ?? 0;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new Error("maxRetries must be a non-negative safe integer");
  }
  const current = getTransactionState();
  if (current) {
    if (options.join !== true) {
      throw new Error(
        "nested withTransactionScope is not supported without join: true",
      );
    }
    if (current.scope.readOnly) {
      throw new Error("a read snapshot cannot start a write transaction");
    }
    if (current.scope.isolationLevel !== isolation) {
      throw new Error("cannot join a transaction with different isolation");
    }
    return current.join(callback);
  }
  return runTransaction(callback, isolation, maxRetries);
}

/**
 * A standalone snapshot uses PostgreSQL REPEATABLE READ READ ONLY.
 * Within a snapshot or a serializable writer, reuse the owner's view,
 * including its own writes. Never change an existing transaction's mode.
 */
export async function withReadSnapshot<T>(
  callback: (scope: TransactionScope) => Promise<T>,
): Promise<T> {
  const current = getTransactionState();
  if (current) {
    if (current.scope.isolationLevel === "read committed") {
      throw new Error("a read snapshot requires stable transaction isolation");
    }
    return current.join(callback);
  }
  return runTransaction(callback, "repeatable read", 0);
}

async function runTransaction<T>(
  callback: (scope: TransactionScope) => Promise<T>,
  isolation: TransactionScope["isolationLevel"],
  maxRetries: number,
): Promise<T> {
  const db = DB.getInstance();
  if (db.db.dialect !== Dialect.Postgres) {
    throw new Error("withTransactionScope only supports PostgreSQL");
  }

  for (let attempt = 0; ; attempt++) {
    const client = await db.getNewClient();
    const state = new TransactionAttempt(client, isolation, attempt);
    let discard = false;
    let failure: { error: unknown } | undefined;
    let value: T;
    const observers: (() => void | Promise<void>)[] = [];
    try {
      const mode = state.scope.readOnly ? " READ ONLY" : "";
      await client.query(
        `BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}${mode}`,
      );
      value = await state.run(callback);
      state.checkComplete();
      if (state.validators.size) {
        await state.validate(client);
      }
      if (!state.scope.readOnly) {
        for (const cache of state.caches.keys()) {
          observers.push(async () => cache.clearCache());
        }
      }
      observers.push(...state.publications.values(), ...state.afterCommit);
      await state.close();
      await client.query("COMMIT");
    } catch (error) {
      failure = { error: state.fail(error) };
      await state.close();
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = true;
        log("error", rollbackError);
      }
    } finally {
      try {
        await client.release(discard || undefined);
      } catch (error) {
        discard = true;
        log("error", error);
      }
    }
    if (failure) {
      const code = getSQLState(failure.error);
      if (
        !discard &&
        attempt < maxRetries &&
        (code === "40001" || code === "40P01")
      ) {
        continue;
      }
      throw failure.error;
    }
    // Once committed, neither cleanup nor observer failures can cause replay.
    for (const observe of observers) {
      try {
        await observe();
      } catch (error) {
        log("error", error);
      }
    }
    return value!;
  }
}
