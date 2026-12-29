import {
  assertReader,
  readVersion,
  getTransactionState,
} from "./transaction_context";

export function memoizeNoArgs<T>(fn: () => T): () => T {
  let called = false;
  let value: T;

  return () => {
    if (called) {
      return value;
    }
    value = fn();
    called = true;
    return value;
  };
}

/** Queries own snapshots independently of the viewer's request cache. */
export function memoizeQuery<T>(load: () => Promise<T>): () => Promise<T> {
  const version = readVersion();
  const cached = getTransactionState()?.validating ? load : memoizeNoArgs(load);
  return () => {
    assertReader(version);
    const result = cached();
    if (!version) {
      return result;
    }
    return result.then((value) => {
      assertReader(version);
      return value;
    });
  };
}
