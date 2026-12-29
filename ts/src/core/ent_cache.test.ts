import { TestContext } from "../testutils/context/test_context";
import { Eq } from "./clause";
import DB, { QueryResult } from "./db";
import { loadRow, loadRowX, loadRows, performRawQuery } from "./ent";
import {
  getLoaderCacheMaxEntries,
  setLoaderCacheMaxEntries,
} from "./loaders/loader";
import { setMetricsHook } from "./metrics";

function setup() {
  const context = new TestContext();
  const options = {
    tableName: "items",
    fields: ["id"],
    clause: Eq("id", 1),
    context,
  };
  const query = jest.fn<Promise<QueryResult>, []>();
  const queryAll = jest.fn<Promise<QueryResult>, []>();
  jest.spyOn(DB, "getInstance").mockReturnValue({
    getPool: () => ({ query, queryAll }),
  } as unknown as DB);
  return { context, options, query, queryAll };
}

afterEach(() => {
  jest.restoreAllMocks();
  setMetricsHook();
});

test.each([
  "row",
  "list",
])("a late %s cannot overwrite a read after invalidation", async (kind) => {
  const { context, options, query, queryAll } = setup();
  const execute = kind === "row" ? query : queryAll;
  const read = () => (kind === "row" ? loadRow(options) : loadRows(options));
  let finish!: (res: QueryResult) => void;
  execute
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, data: "new" }] });
  const first = read();
  context.cache.clearCache();
  const fresh = await read();
  finish({ rowCount: 1, rows: [{ id: 1, data: "old" }] });
  expect(await first).not.toEqual(fresh);
  expect(await read()).toEqual(fresh);
  expect(execute).toHaveBeenCalledTimes(2);
});

test.each([
  true,
  false,
])("shares pending and completed reads (found = %s)", async (found) => {
  const { options, query, queryAll } = setup();
  const rows = found ? [{ id: 1 }] : [];
  const row = rows[0] ?? null;
  const result = { rows, rowCount: rows.length };
  query.mockResolvedValue(result);
  queryAll.mockResolvedValue(result);
  const onQueryCacheHit = jest.fn();
  setMetricsHook({ onQueryCacheHit });
  const read = () => Promise.all([loadRow(options), loadRows(options)]);
  expect(await Promise.all([read(), read(), read()])).toEqual(
    Array(3).fill([row, rows]),
  );
  const sources = () => onQueryCacheHit.mock.calls.map(([hit]) => hit.source);
  expect(sources()).toEqual(Array(4).fill("inflight"));
  onQueryCacheHit.mockClear();
  expect(await read()).toEqual([row, rows]);
  expect(sources()).toEqual(["completed", "completed"]);
  if (found) {
    await expect(loadRowX(options)).resolves.toEqual(row);
  } else {
    await expect(loadRowX(options)).rejects.toThrow("couldn't find row");
  }
  expect(query).toHaveBeenCalledTimes(1);
  expect(queryAll).toHaveBeenCalledTimes(1);
});

test("separates contexts, tables and clauses and leaves uncached SQL alone", async () => {
  const { options, query, queryAll } = setup();
  const empty = { rows: [], rowCount: 0 };
  query.mockResolvedValue(empty);
  queryAll.mockResolvedValue(empty);
  await Promise.all([
    loadRow(options),
    loadRow({ ...options, context: new TestContext() }),
    loadRow({ ...options, tableName: "other" }),
    loadRow({ ...options, clause: Eq("id", 2) }),
    loadRow({ ...options, context: undefined }),
    loadRow({ ...options, context: undefined }),
    performRawQuery("SELECT 1", []),
    performRawQuery("SELECT 1", []),
  ]);
  expect(query).toHaveBeenCalledTimes(6);
  expect(queryAll).toHaveBeenCalledTimes(2);
});

test.each([
  "row",
  "list",
])("failed %s reads share one rejection and can retry", async (kind) => {
  const { options, query, queryAll } = setup();
  const execute = kind === "row" ? query : queryAll;
  const read = () => (kind === "row" ? loadRow(options) : loadRows(options));
  const sources: (string | undefined)[] = [];
  setMetricsHook({ onQueryCacheHit: ({ source }) => sources.push(source) });
  const error = new Error("offline");
  execute
    .mockRejectedValueOnce(error)
    .mockResolvedValue({ rows: [], rowCount: 0 });
  expect(await Promise.allSettled([read(), read()])).toEqual(
    Array(2).fill({ status: "rejected", reason: error }),
  );
  expect(sources).toEqual(["inflight"]);
  await read();
  expect(sources).toEqual(["inflight"]);
  await read();
  expect(sources).toEqual(["inflight", "completed"]);
  expect(execute).toHaveBeenCalledTimes(2);
});

test("a previous failure cannot clear a pending retry after reset", async () => {
  const { context, options, query } = setup();
  let fail!: (err: Error) => void;
  let finish!: (res: QueryResult) => void;
  query
    .mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  const old = loadRow(options);
  context.cache.reset();
  const retry = loadRow(options);
  fail(new Error("late"));
  await expect(old).rejects.toThrow("late");
  const concurrent = loadRow(options);
  finish({ rowCount: 1, rows: [{ id: 1 }] });
  expect(await concurrent).toEqual(await retry);
  expect(query).toHaveBeenCalledTimes(2);
});

test("a prime supersedes a pending miss", async () => {
  const { context, options, query } = setup();
  query.mockResolvedValue({ rowCount: 0, rows: [] });
  const pending = loadRow(options);
  context.cache.primeCache(options, { id: 1 });
  expect(await pending).toBeNull();
  expect(await loadRow(options)).toEqual({ id: 1 });
});

test("multiple matching rows are never cached as a missing row", async () => {
  const { options, query } = setup();
  query
    .mockResolvedValueOnce({ rowCount: 2, rows: [{}, {}] })
    .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1 }] });
  expect(await loadRow(options)).toBeNull();
  expect(await loadRow(options)).toEqual({ id: 1 });
});

test("bounded query caches evict old misses", async () => {
  const limit = getLoaderCacheMaxEntries();
  try {
    setLoaderCacheMaxEntries(1);
    const { options, query } = setup();
    query.mockResolvedValue({ rowCount: 0, rows: [] });
    await loadRow(options);
    await loadRow({ ...options, clause: Eq("id", 2) });
    await loadRow(options);
    expect(query).toHaveBeenCalledTimes(3);
  } finally {
    setLoaderCacheMaxEntries(limit);
  }
});

test("supports caches with only synchronous getters and primeCache", async () => {
  const { context, options, query, queryAll } = setup();
  const cache = context.cache;
  const legacy = {
    ...options,
    context: {
      getViewer: () => context.viewer,
      cache: {
        getCachedRow: cache.getCachedRow.bind(cache),
        getCachedRows: cache.getCachedRows.bind(cache),
        primeCache: cache.primeCache.bind(cache),
        clearCache: cache.clearCache.bind(cache),
        reset: cache.reset.bind(cache),
        getLoader: cache.getLoader.bind(cache),
        getLoaderWithLoadMany: cache.getLoaderWithLoadMany.bind(cache),
      },
    },
  };
  const result = { rowCount: 1, rows: [{ id: 1 }] };
  query.mockResolvedValue(result);
  queryAll.mockResolvedValue(result);
  for (let i = 0; i < 2; i++) {
    expect(await loadRow(legacy)).toEqual(result.rows[0]);
    expect(await loadRows(legacy)).toEqual(result.rows);
  }
  expect(query).toHaveBeenCalledTimes(1);
  expect(queryAll).toHaveBeenCalledTimes(1);
});
