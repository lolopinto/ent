import { cacheDiagnosticKey } from "../cache_utils";
import { ObjectLoader, ObjectLoaderFactory } from "./object_loader";
import {
  getLoaderCacheMaxEntries,
  getLoaderMaxBatchSize,
  setLoaderCacheMaxEntries,
  setLoaderMaxBatchSize,
} from "./loader";
import { createRowForTest, editRowForTest } from "../../testutils/write";
import { TestContext } from "../../testutils/context/test_context";
import { setLogLevels } from "../logger";
import { MockLogs } from "../../testutils/mock_log";
import { Data, ID } from "../base";
import { buildQuery } from "../query_impl";
import * as clause from "../clause";
import {
  createTestUser,
  createEdges,
  tempDBTables,
} from "../../testutils/fake_data/test_helpers";
import {
  userLoader,
  userEmailLoader,
  userPhoneNumberLoader,
  FakeUser,
} from "../../testutils/fake_data/";
import {
  integer,
  setupPostgres,
  setupSqlite,
  table,
  text,
  timestamp,
} from "../../testutils/db/temp_db";
import { advanceTo } from "jest-date-mock";
import { convertDate } from "../convert";

const ml = new MockLogs();

interface LoaderRow {
  id: ID;
  first_name: string;
}

function requireValue<T>(value: T | Error | null): T {
  if (value instanceof Error) {
    throw value;
  }
  if (value === null) {
    throw new Error("expected a value for this key");
  }
  return value;
}

const usersLoaderFactory = new ObjectLoaderFactory<LoaderRow>({
  tableName: "users",
  fields: ["id", "first_name"],
  key: "id",
});

const usersLoaderFactoryDeleted =
  new ObjectLoaderFactory<LoaderRowWithCustomClause>({
    tableName: "users",
    fields: ["id", "first_name", "deleted_at"],
    key: "id",
    clause: clause.Eq("deleted_at", null),
  });

const usersLoaderFactoryDeletedNoClause =
  new ObjectLoaderFactory<LoaderRowWithCustomClause>({
    tableName: "users",
    fields: ["id", "first_name", "deleted_at"],
    key: "id",
  });

const usersLoaderFactoryDeletedFunc =
  new ObjectLoaderFactory<LoaderRowWithCustomClause>({
    tableName: "users",
    fields: ["id", "first_name", "deleted_at"],
    key: "id",
    clause: () => clause.Eq("deleted_at", null),
    instanceKey: "users:transformedReadClause",
  });

const getNewLoader = (context: boolean | TestContext = true) => {
  return usersLoaderFactory.createLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

const getNewCountLoader = (context: boolean | TestContext = true) => {
  return usersLoaderFactory.createCountLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

interface LoaderRowWithCustomClause extends LoaderRow {
  deleted_at: Date;
}

const getNewLoaderWithCustomClause = (
  context: boolean | TestContext = true,
) => {
  return usersLoaderFactoryDeleted.createLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

const getNewCountLoaderWithCustomClause = (
  context: boolean | TestContext = true,
) => {
  return usersLoaderFactoryDeleted.createCountLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

const getNewLoaderWithCustomClauseFunc = (
  context: boolean | TestContext = true,
) => {
  return usersLoaderFactoryDeletedFunc.createLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

const getNewCountLoaderWithCustomClauseFunc = (
  context: boolean | TestContext = true,
) => {
  return usersLoaderFactoryDeletedFunc.createCountLoader(
    context
      ? typeof context === "boolean"
        ? new TestContext()
        : context
      : undefined,
  );
};

// deleted_at field but no custom_clause
// behavior when we're ignoring deleted_at. exception...
const getNewLoaderWithDeletedAtField = (context: boolean = true) => {
  return usersLoaderFactoryDeletedNoClause.createLoader(
    context ? new TestContext() : undefined,
  );
};

async function create(id?: ID) {
  await createRowForTest({
    tableName: "users",
    fields: {
      id: id || 1,
      first_name: "Jon",
    },
  });

  // clear post insert
  ml.clear();
}

async function createWithNullDeletedAt(id?: ID) {
  await createRowForTest({
    tableName: "users",
    fields: {
      id: id || 1,
      first_name: "Jon",
      deleted_at: null,
    },
  });

  // clear post insert
  ml.clear();
}

async function createWithDeletedAt(id?: ID) {
  const r = await createRowForTest(
    {
      tableName: "users",
      fields: {
        id: id || 1,
        first_name: "Jon",
        deleted_at: new Date().toISOString(),
      },
    },
    "RETURNING *",
  );

  // clear post insert
  ml.clear();
  return r;
}

const getTables = () => {
  const tables = tempDBTables();
  tables.push(
    table(
      "users",
      integer("id", { primaryKey: true }),
      text("first_name"),
      timestamp("deleted_at", { nullable: true }),
    ),
  );
  return tables;
};

describe("postgres", () => {
  setupPostgres(getTables);
  beforeAll(async () => {
    setLogLevels(["query", "cache"]);
    ml.mock();

    await createEdges();
  });

  beforeEach(() => {
    ml.clear();
  });

  afterAll(() => {
    ml.restore();
  });
  commonTests();
});

describe("sqlite", () => {
  setupSqlite(`sqlite:///object_loader.db`, getTables);

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();
  });

  beforeEach(async () => {
    await createEdges();
    ml.clear();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
  });
  commonTests();
});

function transformDeletedAt(row: Data | null) {
  if (row === null) {
    return null;
  }
  if (row.deleted_at === null || row.deleted_at === undefined) {
    return row;
  }
  row.deleted_at = convertDate(row.deleted_at);
  return row;
}

function commonTests() {
  test("metadata, empty batches and clearing leave both loaders unused", async () => {
    const loader = getNewLoader();
    expect(loader.getOptions()).toBe(usersLoaderFactory.options);
    expect(await loader.loadMany([] as ID[])).toEqual([]);
    loader.clearAll();
    expect(loader["idBatch"]).toBeUndefined();
    expect(loader["clauseBatch"]).toBeUndefined();
  });

  test("clause loading and ID priming initialize independently", async () => {
    await create();
    // Exercise DataLoader caching independently of the context's row cache.
    const context = new TestContext();
    const loader = usersLoaderFactory.createLoader({
      getViewer: () => context.getViewer(),
    });
    const byID = clause.Eq<LoaderRow>("id", 1);
    const rows = await loader.load(byID);
    expect(rows).toEqual([{ id: 1, first_name: "Jon" }]);
    expect(loader["idBatch"]).toBeUndefined();
    expect(await loader.load(byID)).toBe(rows);

    const primed = { id: 1, first_name: "Arya" };
    loader.primeAll(primed);
    expect(await loader.load(1)).toBe(primed);
    expect(loader["primedLoaders"]).toBeUndefined();
    loader.clearAll();
    expect(await loader.load(1)).toEqual(rows![0]);
    expect(await loader.load(byID)).not.toBe(rows);
  });

  test("the ID cache uses the limit in effect at construction", async () => {
    const previous = getLoaderCacheMaxEntries();
    let loader: ObjectLoader<LoaderRow>;
    try {
      setLoaderCacheMaxEntries(1);
      loader = getNewLoader();
    } finally {
      setLoaderCacheMaxEntries(previous);
    }
    loader.prime({ id: 101, first_name: "Jon" });
    loader.prime({ id: 102, first_name: "Arya" });
    expect(await loader.load(101)).toBeNull();
    expect(loader["clauseBatch"]).toBeUndefined();
  });

  test("loadMany preserves per-key errors for IDs, clauses and counts", async () => {
    const error = new Error("failed to build predicate");
    const factory = new ObjectLoaderFactory<LoaderRow>({
      ...usersLoaderFactory.options,
      instanceKey: "failing-predicate",
      clause: () => {
        throw error;
      },
    });
    const context = new TestContext();
    const loader = factory.createLoader(context);
    const count = factory.createCountLoader(context);
    const row = { id: 1, first_name: "Jon" };
    loader.prime(row);
    const filter = clause.Eq<LoaderRow>("id", 2);

    const ids = await loader.loadMany([1, 2, 1]);
    const rows = await loader.loadMany([filter]);
    const counts = await count.loadMany([filter]);
    // Check the inferred public result types as well as the runtime positions.
    const expectedIDs: typeof ids = [row, error, row];
    const expectedRows: typeof rows = [error];
    const expectedCounts: typeof counts = [error];
    expect(ids).toEqual(expectedIDs);
    expect(rows).toEqual(expectedRows);
    expect(counts).toEqual(expectedCounts);

    await expect(loader.load(2)).rejects.toBe(error);
    await expect(factory.createLoader().loadMany([2])).rejects.toBe(error);
  });

  test("with context. cache hit", async () => {
    await create();
    const loader = getNewLoader();

    const row = await loader.load(1);
    expect(row).toEqual({
      id: 1,
      first_name: "Jon",
    });
    const row2 = await loader.load(1);
    expect(row).toBe(row2);
  });

  async function testWithCustomClause(
    getLoader: () => ObjectLoader<LoaderRowWithCustomClause>,
  ) {
    await createWithNullDeletedAt();
    const loader = getLoader();

    const row = await loader.load(1);
    expect(row).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: null,
    });
    const row2 = await loader.load(1);
    expect(row).toBe(row2);
  }

  test("with context custom clause. cache hit", async () => {
    await testWithCustomClause(getNewLoaderWithCustomClause);
  });

  test("with context custom clause function. cache hit", async () => {
    await testWithCustomClause(getNewLoaderWithCustomClauseFunc);
  });

  async function testWithCustomClauseDeletedAt(
    getLoader: () => ObjectLoader<LoaderRowWithCustomClause>,
  ) {
    await createWithDeletedAt();
    const loader = getLoader();

    const row = await loader.load(1);
    expect(row).toEqual(null);
    const row2 = await loader.load(1);
    expect(row2).toBe(null);
  }

  test("with context. deleted at set. cache hit. normal query", async () => {
    await testWithCustomClauseDeletedAt(getNewLoaderWithCustomClause);
  });

  test("with context. deleted at set. function. cache hit. normal query", async () => {
    await testWithCustomClauseDeletedAt(getNewLoaderWithCustomClauseFunc);
  });

  test("with context. deleted at set. cache hit. bypass transform", async () => {
    const d = new Date();
    advanceTo(d);
    await createWithDeletedAt();
    const loader = getNewLoaderWithDeletedAtField();

    const row = await loader.load(1);
    expect(transformDeletedAt(row)).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: d,
    });
    const row2 = await loader.load(1);
    expect(row).toBe(row2);
  });

  test("with context. cache miss", async () => {
    const loader = getNewLoader();

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name"],
      clause: clause.IntegerIn("id", [1]),
    });
    const row = await loader.load(1);

    expect(row).toBe(null);
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    const row2 = await loader.load(1);
    expect(row2).toBe(null);
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(1),
      tableName: "users",
    });
  });

  async function testWithCustomClauseCacheMiss(
    getLoader: () => ObjectLoader<LoaderRowWithCustomClause>,
  ) {
    const loader = getLoader();

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.And(
        clause.IntegerIn("id", [1]),
        clause.Eq("deleted_at", null),
      ),
    });
    const row = await loader.load(1);

    expect(row).toBe(null);
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    const row2 = await loader.load(1);
    expect(row2).toBe(null);
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(1),
      tableName: "users",
    });
  }

  test("with context. custom clause. cache miss", async () => {
    await testWithCustomClauseCacheMiss(getNewLoaderWithCustomClause);
  });

  test("with context. custom clause func. cache miss", async () => {
    await testWithCustomClauseCacheMiss(getNewLoaderWithCustomClauseFunc);
  });

  test("without context. cache hit", async () => {
    await create();

    const loader = getNewLoader(false);

    const row = await loader.load(1);
    expect(row).toEqual({
      id: 1,
      first_name: "Jon",
    });

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name"],
      // no context so just clause.Eq
      clause: clause.Eq("id", 1),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    const row2 = await loader.load(1);

    expect(row).toStrictEqual(row2);
    expect(row).not.toBe(row2);

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  });

  async function testWithoutContextCustomClauseCacheHit(
    getLoader: (context?: boolean) => ObjectLoader<LoaderRowWithCustomClause>,
  ) {
    await createWithNullDeletedAt();

    const loader = getLoader(false);

    const row = await loader.load(1);
    expect(row).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: null,
    });

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.And(clause.Eq("id", 1), clause.Eq("deleted_at", null)),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    const row2 = await loader.load(1);

    expect(row).toStrictEqual(row2);
    expect(row).not.toBe(row2);

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  }

  test("without context. custom clause. cache hit", async () => {
    await testWithoutContextCustomClauseCacheHit(getNewLoaderWithCustomClause);
  });

  test("without context. custom clause func. cache hit", async () => {
    await testWithoutContextCustomClauseCacheHit(
      getNewLoaderWithCustomClauseFunc,
    );
  });

  async function withoutContextDeletedAtCacheHit(
    getLoader: (context?: boolean) => ObjectLoader<LoaderRowWithCustomClause>,
  ) {
    await createWithDeletedAt();

    const loader = getLoader(false);

    const row = await loader.load(1);
    expect(row).toBe(null);

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.And(clause.Eq("id", 1), clause.Eq("deleted_at", null)),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    await loader.load(1);

    expect(row).toBe(null);

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  }

  test("without context. deleted_at set. cache hit. normal query", async () => {
    await withoutContextDeletedAtCacheHit(getNewLoaderWithCustomClause);
  });

  test("without context. deleted_at set. custom clause func. cache hit. normal query", async () => {
    await withoutContextDeletedAtCacheHit(getNewLoaderWithCustomClauseFunc);
  });

  test("without context. deleted_at set. cache hit. bypass transform", async () => {
    const d = new Date();
    advanceTo(d);
    await createWithDeletedAt();

    const loader = getNewLoaderWithDeletedAtField(false);

    const row = await loader.load(1);
    expect(transformDeletedAt(row)).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: d,
    });

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.Eq("id", 1),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    const row2 = await loader.load(1);

    expect(transformDeletedAt(row)).toStrictEqual(transformDeletedAt(row2));
    expect(row).not.toBe(row2);

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  });

  test("without context. cache miss", async () => {
    const loader = getNewLoader(false);

    const row = await loader.load(1);
    expect(row).toBeNull();

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name"],
      // no context so just clause.Eq
      clause: clause.Eq("id", 1),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    const row2 = await loader.load(1);

    expect(row2).toBeNull();

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  });

  async function testWithoutContextCustomClauseCacheMiss(
    getLoader: (context?: boolean) => ObjectLoader<Data>,
  ) {
    const loader = getLoader(false);

    const row = await loader.load(1);
    expect(row).toBeNull();

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.And(clause.Eq("id", 1), clause.Eq("deleted_at", null)),
    });
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [1],
    });

    // same data loaded  but not same row
    const row2 = await loader.load(1);

    expect(row2).toBeNull();

    // new query was made
    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: expQuery,
      values: [1],
    });
  }

  test("without context. custom clause. cache miss", async () => {
    await testWithoutContextCustomClauseCacheMiss(getNewLoaderWithCustomClause);
  });

  test("without context. custom clause func. cache miss", async () => {
    await testWithoutContextCustomClauseCacheMiss(
      getNewLoaderWithCustomClauseFunc,
    );
  });

  test("multi-ids. with context", async () => {
    await verifyMultiIDsDataAvail(
      getNewLoader,
      verifyMultiIDsGroupQuery,
      verifyMultiIDsCacheHit,
    );
  });

  test("multi-ids custom clause. with context", async () => {
    await verifyMultiIDsDataAvail(
      getNewLoaderWithCustomClause,
      verifyMultiIDsCustomClauseGroupQuery,
      verifyMultiIDsCacheHit,
      createWithNullDeletedAt,
    );
  });

  test("multi-ids custom clause func. with context", async () => {
    await verifyMultiIDsDataAvail(
      getNewLoaderWithCustomClauseFunc,
      verifyMultiIDsCustomClauseGroupQuery,
      verifyMultiIDsCacheHit,
      createWithNullDeletedAt,
    );
  });

  test.each([
    true,
    false,
  ])("loadMany returns a row or miss for every repeated ID (context %s)", async (withContext) => {
    await create(1);
    await create(2);
    const one = { id: 1, first_name: "Jon" };
    const two = { id: 2, first_name: "Jon" };
    const loader = getNewLoader(withContext);
    expect(await loader.loadMany([1, 2, 1])).toEqual([one, two, one]);
    expect(await loader.loadMany([2, 2, 2])).toEqual([two, two, two]);
    expect(await loader.loadMany([3, 1, 3, 2])).toEqual([null, one, null, two]);
  });

  test("direct loadMany preserves duplicates across batch boundaries", async () => {
    await create(1);
    await create(2);
    const previous = getLoaderMaxBatchSize();
    try {
      setLoaderMaxBatchSize(2);
      const ids = [2, 1, 3, 2, 1, 3, 2];
      const rows = await getNewLoader(false).loadMany(ids);
      const one = { id: 1, first_name: "Jon" };
      const two = { id: 2, first_name: "Jon" };
      expect(rows).toEqual([two, one, null, two, one, null, two]);
      const queries = ml.logs.filter((log) => log?.query);
      expect(queries.map((log) => log.values)).toEqual([[2, 1], [3]]);
    } finally {
      setLoaderMaxBatchSize(previous);
    }
  });

  test("single ID batches keep misses and reject unexpected keys", async () => {
    await create();
    const loader = getNewLoader(false);
    expect(await loader.loadMany([1])).toEqual([{ id: 1, first_name: "Jon" }]);
    expect(await loader.loadMany([2])).toEqual([null]);
    // The integer column matches the string in SQL, but the JS keys differ.
    await expect(loader.loadMany(["1"])).rejects.toThrow(
      "malformed query. got 1 back but didn't query for it",
    );
    const missingKey = new ObjectLoader({
      ...usersLoaderFactory.options,
      fields: ["first_name"],
    });
    await expect(missingKey.loadMany([1])).rejects.toThrow(
      "need to query for column id",
    );
  });

  test("loadMany chunks by maxBatchSize", async () => {
    const prevMaxBatchSize = getLoaderMaxBatchSize();
    const batchSize = 2;
    setLoaderMaxBatchSize(batchSize);
    try {
      const ids = [1, 2, 3, 4, 5];
      for (const id of ids) {
        await createRowForTest({
          tableName: "users",
          fields: {
            id,
            first_name: `Jon${id}`,
          },
        });
      }

      const orderedIds = [5, 1, 3, 2, 4];
      for (const useContext of [true, false]) {
        ml.clear();
        const loader = getNewLoader(useContext);
        const rows = await loader.loadMany(orderedIds);
        expect(rows.map((row) => requireValue(row).id)).toEqual(orderedIds);

        const queryLogs = ml.logs.filter((log) => log?.query);
        expect(queryLogs.length).toBe(Math.ceil(orderedIds.length / batchSize));
      }
    } finally {
      setLoaderMaxBatchSize(prevMaxBatchSize);
    }
  });

  test("multi-ids. without context", async () => {
    await verifyMultiIDsDataAvail(
      () => getNewLoader(false),
      verifyMultiIDsGroupQueryMiss,
      verifyMultiIDsGroupQueryMiss,
    );
  });

  test("multi-ids custom clause. without context", async () => {
    await verifyMultiIDsDataAvail(
      () => getNewLoaderWithCustomClause(false),
      verifyMultiIDsCustomClauseGroupQueryMiss,
      verifyMultiIDsCustomClauseGroupQueryMiss,
      createWithNullDeletedAt,
    );
  });

  test("multi-ids custom clause func. without context", async () => {
    await verifyMultiIDsDataAvail(
      () => getNewLoaderWithCustomClauseFunc(false),
      verifyMultiIDsCustomClauseGroupQueryMiss,
      verifyMultiIDsCustomClauseGroupQueryMiss,
      createWithNullDeletedAt,
    );
  });

  test("multi-ids.no data. with context", async () => {
    await verifyMultiIDsNoDataAvail(
      getNewLoader,
      verifyMultiIDsGroupQuery,
      verifyMultiIDsCacheHit,
    );
  });

  test("multi-ids. no data custom clause. with context", async () => {
    await verifyMultiIDsNoDataAvail(
      getNewLoaderWithCustomClause,
      verifyMultiIDsCustomClauseGroupQuery,
      verifyMultiIDsCacheHit,
    );
  });

  test("multi-ids. no data custom clause func. with context", async () => {
    await verifyMultiIDsNoDataAvail(
      getNewLoaderWithCustomClauseFunc,
      verifyMultiIDsCustomClauseGroupQuery,
      verifyMultiIDsCacheHit,
    );
  });

  test("multi-ids. no data. without context", async () => {
    await verifyMultiIDsNoDataAvail(
      () => getNewLoader(false),
      verifyMultiIDsGroupQueryMiss,
      verifyMultiIDsGroupQueryMiss,
    );
  });

  test("multi-ids. no data custom clause. without context", async () => {
    await verifyMultiIDsNoDataAvail(
      () => getNewLoaderWithCustomClause(false),
      verifyMultiIDsCustomClauseGroupQueryMiss,
      verifyMultiIDsCustomClauseGroupQueryMiss,
    );
  });

  test("multi-ids. no data custom clause func. without context", async () => {
    await verifyMultiIDsNoDataAvail(
      () => getNewLoaderWithCustomClauseFunc(false),
      verifyMultiIDsCustomClauseGroupQueryMiss,
      verifyMultiIDsCustomClauseGroupQueryMiss,
    );
  });

  test("different loaders with clause, custom clause, custom clause with func. cache hit", async () => {
    await createWithNullDeletedAt();
    const ctx = new TestContext();
    const loader = getNewLoader(ctx);

    const row = await loader.load(1);
    expect(row).toEqual({
      id: 1,
      first_name: "Jon",
    });

    const customLoader = getNewLoaderWithCustomClause(ctx);
    const row2 = await customLoader.load(1);
    expect(row2).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: null,
    });

    const customLoaderFunc = getNewLoaderWithCustomClauseFunc(ctx);
    const row3 = await customLoaderFunc.load(1);
    expect(row3).toEqual({
      id: 1,
      first_name: "Jon",
      deleted_at: null,
    });

    await editRowForTest({
      tableName: "users",
      whereClause: clause.Eq("id", 1),
      fields: {
        deleted_at: new Date(),
      },
      context: ctx,
    });

    const rowPostDelete = await loader.load(1);
    expect(rowPostDelete).toEqual({ id: 1, first_name: "Jon" });

    const row2PostDelete = await customLoader.load(1);
    expect(row2PostDelete).toBe(null);

    const row3PostDelete = await customLoaderFunc.load(1);
    expect(row3PostDelete).toBe(null);
  });

  // custom clause check?
  describe("primed loaders", () => {
    test("id first", async () => {
      const user = await createTestUser();
      ml.clear();

      const ctx = new TestContext();
      await userLoader.createLoader(ctx).load(user.id);

      expect(ml.logs.length).toBe(1);

      const expQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.UuidIn("id", [user.id]),
      });
      expect(ml.logs[0]).toStrictEqual({
        query: expQuery,
        values: [user.id],
      });

      ml.clear();

      await userPhoneNumberLoader.createLoader(ctx).load(user.phoneNumber!);
      expect(ml.logs.length).toBeGreaterThan(1);

      const phoneQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.TextIn("phone_number", [user.phoneNumber]),
      });
      // because of the nature of the nodejs event loop, we don't know when the priming will fire
      // so all we can easily confirm is that this was primed
      expect(ml.logs).toEqual(
        expect.arrayContaining([
          {
            "dataloader-cache-hit": cacheDiagnosticKey(user.phoneNumber),
            tableName: "fake_users",
          },
        ]),
      );

      // confirm phone number query not seen
      ml.logs.forEach((log) =>
        expect(log).not.toMatchObject({
          query: phoneQuery,
          values: [user.phoneNumber],
        }),
      );

      ml.clear();

      await userEmailLoader.createLoader(ctx).load(user.emailAddress);
      expect(ml.logs.length).toBeGreaterThan(1);

      const emailQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.TextIn("email_address", [user.emailAddress]),
      });
      // because of the nature of the nodejs event loop, we don't know when the priming will fire
      // so all we can easily confirm is that this was primed
      expect(ml.logs).toEqual(
        expect.arrayContaining([
          {
            "dataloader-cache-hit": cacheDiagnosticKey(user.emailAddress),
            tableName: "fake_users",
          },
        ]),
      );

      // confirm email query not seen
      ml.logs.forEach((log) =>
        expect(log).not.toMatchObject({
          query: emailQuery,
          values: [user.emailAddress],
        }),
      );
    });

    // showing order shouldn't matter
    test("other key first", async () => {
      const user = await createTestUser();
      ml.clear();

      const ctx = new TestContext();
      await userPhoneNumberLoader.createLoader(ctx).load(user.phoneNumber!);
      expect(ml.logs.length).toBe(1);

      const phoneQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.TextIn("phone_number", [user.phoneNumber]),
      });

      // confirm phone number query not seen
      expect(ml.logs[0]).toStrictEqual({
        query: phoneQuery,
        values: [user.phoneNumber],
      });

      ml.clear();

      await userLoader.createLoader(ctx).load(user.id);

      expect(ml.logs.length).toBeGreaterThanOrEqual(1);

      // because of the nature of the nodejs event loop, we don't know when the priming will fire
      // so all we can easily confirm is that this was primed
      expect(ml.logs).toEqual(
        expect.arrayContaining([
          {
            "dataloader-cache-hit": cacheDiagnosticKey(user.id),
            tableName: "fake_users",
          },
        ]),
      );

      const expQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.UuidIn("id", [user.id]),
      });
      // confirm id query not seen
      ml.logs.forEach((log) =>
        expect(log).not.toMatchObject({
          query: expQuery,
          values: [user.id],
        }),
      );
      ml.clear();

      await userEmailLoader.createLoader(ctx).load(user.emailAddress);
      expect(ml.logs.length).toBeGreaterThan(1);

      const emailQuery = buildQuery({
        ...FakeUser.loaderOptions(),
        clause: clause.TextIn("email_address", [user.emailAddress]),
      });
      // because of the nature of the nodejs event loop, we don't know when the priming will fire
      // so all we can easily confirm is that this was primed
      expect(ml.logs).toEqual(
        expect.arrayContaining([
          {
            "dataloader-cache-hit": cacheDiagnosticKey(user.emailAddress),
            tableName: "fake_users",
          },
        ]),
      );

      // confirm email query not seen
      ml.logs.forEach((log) =>
        expect(log).not.toMatchObject({
          query: emailQuery,
          values: [user.emailAddress],
        }),
      );
    });
  });

  test("not-primed loaders", async () => {
    const user = await createTestUser();
    ml.clear();

    const ctx = new TestContext();
    const newUserLoaderFactory = new ObjectLoaderFactory({
      ...FakeUser.loaderOptions(),
      key: "id",
    });
    const newUserPhoneLoaderFactory = new ObjectLoaderFactory({
      ...FakeUser.loaderOptions(),
      key: "phone_number",
    });
    const newUserEmailAddressLoaderFactory = new ObjectLoaderFactory({
      ...FakeUser.loaderOptions(),
      key: "email_address",
    });

    await newUserLoaderFactory.createLoader(ctx).load(user.id);

    expect(ml.logs.length).toBe(1);

    const expQuery = buildQuery({
      ...FakeUser.loaderOptions(),
      clause: clause.UuidIn("id", [user.id]),
    });
    expect(ml.logs[0]).toStrictEqual({
      query: expQuery,
      values: [user.id],
    });

    ml.clear();

    await newUserPhoneLoaderFactory.createLoader(ctx).load(user.phoneNumber!);
    expect(ml.logs.length).toBe(1);

    const phoneQuery = buildQuery({
      ...FakeUser.loaderOptions(),
      clause: clause.TextIn("phone_number", [user.phoneNumber]),
    });

    // confirm phone number query seen
    expect(ml.logs[0]).toStrictEqual({
      query: phoneQuery,
      values: [user.phoneNumber],
    });

    ml.clear();

    await newUserEmailAddressLoaderFactory
      .createLoader(ctx)
      .load(user.emailAddress);
    expect(ml.logs.length).toEqual(1);

    const emailQuery = buildQuery({
      ...FakeUser.loaderOptions(),
      clause: clause.TextIn("email_address", [user.emailAddress]),
    });

    expect(ml.logs.length).toBe(1);

    // confirm email query  seen
    expect(ml.logs[0]).toStrictEqual({
      query: emailQuery,
      values: [user.emailAddress],
    });
  });

  test("partial field query with context", async () => {
    const user = await createTestUser();
    ml.clear();

    try {
      await new ObjectLoaderFactory({
        tableName: userLoader.options.tableName,
        fields: ["first_name"],
        key: "id",
      })
        .createLoader(new TestContext())
        .load(user.id);
      throw new Error(`should have thrown`);
    } catch (err) {
      expect((err as Error).message).toMatch(/need to query for column id/);
    }
  });

  test("partial field query without context", async () => {
    const user = await createTestUser();
    ml.clear();

    // currently fine without context see different path...
    const row = await new ObjectLoaderFactory({
      tableName: userLoader.options.tableName,
      fields: ["first_name"],
      key: "id",
    })
      .createLoader(undefined)
      .load(user.id);
    expect(row?.first_name).toBe(user.firstName);
  });

  describe("clause", () => {
    test("cache hit", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      const loader = getNewLoader(true);

      const res = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res?.length).toBe(20);
      const expQuery = buildQuery({
        tableName: "users",
        fields: ["id", "first_name"],
        clause: clause.Greater("id", 10),
      });
      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);

      const res2 = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(res2);

      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
        {
          "dataloader-cache-hit": cacheDiagnosticKey(
            clause.Greater("id", 10).instanceKey(),
          ),
          tableName: "users",
        },
      ]);
    });

    test("query at the same time", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      ml.clear();

      const loader = getNewLoader(true);

      await Promise.all(
        Array.from({ length: 100 }, (_) =>
          loader.load(clause.Greater<LoaderRow>("id", 10)),
        ),
      );

      // only 1 query is sent even though we're doing a bunch at the same time

      const expQuery = buildQuery({
        tableName: "users",
        fields: ["id", "first_name"],
        clause: clause.Greater("id", 10),
      });

      // filter non queries out
      expect(ml.logs.filter((log) => log.query !== undefined)).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);
    });

    test("loadMany", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      ml.clear();

      const loader = getNewLoader(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.Greater("id", 20),
        clause.LessEq("id", 25),
      ];
      await loader.loadMany(clauses);

      expect(ml.logs.length).toBe(3);

      for (const clause of clauses) {
        const expQuery = buildQuery({
          tableName: "users",
          fields: ["id", "first_name"],
          clause: clause,
        });
        expect(ml.logs).toContainEqual({
          query: expQuery,
          values: clause.values(),
        });
      }
    });

    test("loadMany preserves clause order with counts", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      ml.clear();

      const loader = getNewLoader(true);
      const countLoader = getNewCountLoader(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.LessEq("id", 5),
        clause.Greater("id", 20),
      ];

      const [rows, counts] = await Promise.all([
        loader.loadMany(clauses),
        countLoader.loadMany(clauses),
      ]);

      const groups = rows.map(requireValue);
      expect(groups.map((group) => group.length)).toStrictEqual([20, 5, 10]);
      expect(counts).toStrictEqual([20, 5, 10]);

      const [first, second, third] = groups;

      expect(first.every((row) => Number(row.id) > 10)).toBe(true);
      expect(second.every((row) => Number(row.id) <= 5)).toBe(true);
      expect(third.every((row) => Number(row.id) > 20)).toBe(true);
    });

    test("cache hit with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      const loader = getNewLoaderWithCustomClause(true);

      const res = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res?.length).toBe(20);
      const expQuery = buildQuery({
        tableName: "users",
        fields: ["id", "first_name", "deleted_at"],
        clause: clause.And(
          clause.Greater("id", 10),
          clause.Eq("deleted_at", null),
        ),
      });
      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);

      const res2 = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(res2);

      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
        {
          "dataloader-cache-hit": cacheDiagnosticKey(
            clause.Greater("id", 10).instanceKey(),
          ),
          tableName: "users",
        },
      ]);
    });

    test("query at the same time with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      ml.clear();

      const loader = getNewLoaderWithCustomClause(true);

      await Promise.all(
        Array.from({ length: 100 }, (_) =>
          loader.load(clause.Greater<LoaderRow>("id", 10)),
        ),
      );

      // only 1 query is sent even though we're doing a bunch at the same time

      const expQuery = buildQuery({
        tableName: "users",
        fields: ["id", "first_name", "deleted_at"],
        clause: clause.And(
          clause.Greater("id", 10),
          clause.Eq("deleted_at", null),
        ),
      });

      // filter non queries out
      expect(ml.logs.filter((log) => log.query !== undefined)).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);
    });

    test("loadMany with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      ml.clear();

      const loader = getNewLoaderWithCustomClause(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.Greater("id", 20),
        clause.LessEq("id", 25),
      ];
      await loader.loadMany(clauses);

      expect(ml.logs.length).toBe(3);

      for (const cls of clauses) {
        const expQuery = buildQuery({
          tableName: "users",
          fields: ["id", "first_name", "deleted_at"],
          clause: clause.And(cls, clause.Eq("deleted_at", null)),
        });
        expect(ml.logs).toContainEqual({
          query: expQuery,
          values: cls.values(),
        });
      }
    });
  });

  describe("count clause", () => {
    test("cache hit", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      const loader = getNewCountLoader(true);

      const res = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(20);
      const expQuery = buildQuery({
        tableName: "users",
        fields: ["count(*) as count"],
        clause: clause.Greater("id", 10),
      });
      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);

      const res2 = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(res2);

      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
        {
          "dataloader-cache-hit": cacheDiagnosticKey(
            `${clause.Greater("id", 10).instanceKey()}:count`,
          ),
          tableName: "users",
        },
      ]);
    });

    test("query at the same time", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      ml.clear();

      const loader = getNewCountLoader(true);

      await Promise.all(
        Array.from({ length: 100 }, (_) =>
          loader.load(clause.Greater<LoaderRow>("id", 10)),
        ),
      );

      // only 1 query is sent even though we're doing a bunch at the same time

      const expQuery = buildQuery({
        tableName: "users",
        fields: ["count(*) as count"],
        clause: clause.Greater("id", 10),
      });

      // filter non queries out
      expect(ml.logs.filter((log) => log.query !== undefined)).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);
    });

    test("loadMany", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) => create(idx + 1)),
      );

      ml.clear();

      const loader = getNewCountLoader(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.Greater("id", 20),
        clause.LessEq("id", 25),
      ];
      await loader.loadMany(clauses);

      expect(ml.logs.length).toBe(3);

      for (const clause of clauses) {
        const expQuery = buildQuery({
          tableName: "users",
          fields: ["count(*) as count"],
          clause: clause,
        });
        expect(ml.logs).toContainEqual({
          query: expQuery,
          values: clause.values(),
        });
      }
    });

    test("cache hit with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      const loader = getNewCountLoaderWithCustomClause(true);

      const res = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(20);
      const expQuery = buildQuery({
        tableName: "users",
        fields: ["count(*) as count"],
        clause: clause.And(
          clause.Greater("id", 10),
          clause.Eq("deleted_at", null),
        ),
      });
      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);

      const res2 = await loader.load(clause.Greater<LoaderRow>("id", 10));
      expect(res).toBe(res2);

      expect(ml.logs).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
        {
          "dataloader-cache-hit": cacheDiagnosticKey(
            `${clause.Greater("id", 10).instanceKey()}:count`,
          ),
          tableName: "users",
        },
      ]);
    });

    test("query at the same time with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      ml.clear();

      const loader = getNewCountLoaderWithCustomClause(true);

      await Promise.all(
        Array.from({ length: 100 }, (_) =>
          loader.load(clause.Greater<LoaderRow>("id", 10)),
        ),
      );

      // only 1 query is sent even though we're doing a bunch at the same time

      const expQuery = buildQuery({
        tableName: "users",
        fields: ["count(*) as count"],
        clause: clause.And(
          clause.Greater("id", 10),
          clause.Eq("deleted_at", null),
        ),
      });

      // filter non queries out
      expect(ml.logs.filter((log) => log.query !== undefined)).toStrictEqual([
        {
          query: expQuery,
          values: [10],
        },
      ]);
    });

    test("loadMany with custom clause", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      ml.clear();

      const loader = getNewCountLoaderWithCustomClause(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.Greater("id", 20),
        clause.LessEq("id", 25),
      ];
      await loader.loadMany(clauses);

      expect(ml.logs.length).toBe(3);

      for (const cls of clauses) {
        const expQuery = buildQuery({
          tableName: "users",
          fields: ["count(*) as count"],
          clause: clause.And(cls, clause.Eq("deleted_at", null)),
        });
        expect(ml.logs).toContainEqual({
          query: expQuery,
          values: cls.values(),
        });
      }
    });

    test("loadMany with custom clause func", async () => {
      await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          createWithNullDeletedAt(idx + 1),
        ),
      );

      ml.clear();

      const loader = getNewCountLoaderWithCustomClauseFunc(true);

      const clauses: clause.Clause<LoaderRow>[] = [
        clause.Greater("id", 10),
        clause.Greater("id", 20),
        clause.LessEq("id", 25),
      ];
      const res = await loader.loadMany(clauses);
      expect(res).toStrictEqual([20, 10, 25]);

      expect(ml.logs.length).toBe(3);

      for (const cls of clauses) {
        const expQuery = buildQuery({
          tableName: "users",
          fields: ["count(*) as count"],
          clause: clause.And(cls, clause.Eq("deleted_at", null)),
        });
        expect(ml.logs).toContainEqual({
          query: expQuery,
          values: cls.values(),
        });
      }
    });
  });

  test("combinations", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, idx) => create(idx + 1)));

    const loader = getNewLoader(true);

    const res = await loader.load(clause.Greater<LoaderRow>("id", 10));
    expect(res?.length).toBe(20);

    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name"],
      clause: clause.Greater("id", 10),
    });
    expect(ml.logs).toStrictEqual([
      {
        query: expQuery,
        values: [10],
      },
    ]);
    ml.clear();

    const countLoader = getNewCountLoader(true);
    const count = await countLoader.load(clause.Greater<LoaderRow>("id", 10));
    expect(count).toBe(20);

    const expQuery2 = buildQuery({
      tableName: "users",
      fields: ["count(*) as count"],
      clause: clause.Greater("id", 10),
    });
    expect(ml.logs).toStrictEqual([
      {
        query: expQuery2,
        values: [10],
      },
    ]);

    ml.clear();

    const [res2, count2] = await Promise.all([
      loader.load(clause.Greater<LoaderRow>("id", 10)),
      countLoader.load(clause.Greater<LoaderRow>("id", 10)),
    ]);
    expect(res2).toBe(res);
    expect(count2).toBe(20);

    expect(ml.logs).toStrictEqual([
      {
        "dataloader-cache-hit": cacheDiagnosticKey(
          clause.Greater("id", 10).instanceKey(),
        ),
        tableName: "users",
      },
      {
        "dataloader-cache-hit": cacheDiagnosticKey(
          `${clause.Greater("id", 10).instanceKey()}:count`,
        ),
        tableName: "users",
      },
    ]);
  });
}

async function verifyMultiIDsDataAvail(
  loaderFn: () => ObjectLoader<LoaderRow>,
  verifyPostFirstQuery: (ids: ID[]) => void,
  verifyPostSecondQuery: (ids: ID[]) => void,
  createFn?: (id?: ID) => Promise<void> | undefined,
) {
  if (createFn === undefined) {
    createFn = create;
  }
  const ids = [1, 2, 3, 4, 5];
  await Promise.all(ids.map((id) => createFn!(id)));
  const loader = loaderFn();

  const rows = await Promise.all(ids.map((id) => loader.load(id)));

  for (let i = 0; i < ids.length; i++) {
    const row = rows[i];
    expect(row).toBeDefined();
    expect(row?.id, `${i}th index`).toEqual(ids[i]);
    expect(row?.first_name).toBe("Jon");
  }
  verifyPostFirstQuery(ids);

  ml.clear();

  const rows2 = await Promise.all(ids.map((id) => loader.load(id)));
  expect(rows).toStrictEqual(rows2);

  verifyPostSecondQuery(ids);
}

async function verifyMultiIDsNoDataAvail(
  loaderFn: () => ObjectLoader<LoaderRow>,
  verifyPostFirstQuery: (ids: ID[]) => void,
  verifyPostSecondQuery: (ids: ID[]) => void,
) {
  const ids = [1, 2, 3, 4, 5];
  const loader = loaderFn();

  const rows = await Promise.all(ids.map((id) => loader.load(id)));

  for (let i = 0; i < ids.length; i++) {
    const row = rows[i];
    expect(row).toBeNull();
  }
  verifyPostFirstQuery(ids);

  ml.clear();

  const rows2 = await Promise.all(ids.map((id) => loader.load(id)));
  expect(rows).toStrictEqual(rows2);

  verifyPostSecondQuery(ids);
}

function verifyMultiIDsGroupQuery(ids: ID[]) {
  const expQuery = buildQuery({
    tableName: "users",
    fields: ["id", "first_name"],
    clause: clause.UuidIn("id", ids),
  });

  expect(ml.logs.length).toBe(1);
  expect(ml.logs[0]).toStrictEqual({
    query: expQuery,
    values: ids,
  });
}

function verifyMultiIDsCustomClauseGroupQuery(ids: ID[]) {
  const expQuery = buildQuery({
    tableName: "users",
    fields: ["id", "first_name", "deleted_at"],
    clause: clause.And(clause.UuidIn("id", ids), clause.Eq("deleted_at", null)),
  });

  expect(ml.logs.length).toBe(1);
  expect(ml.logs[0]).toStrictEqual({
    query: expQuery,
    values: ids,
  });
}

function verifyMultiIDsGroupQueryMiss(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name"],
      clause: clause.Eq("id", ids[idx]),
    });
    expect(log).toStrictEqual({
      query: expQuery,
      values: [ids[idx]],
    });
  });
}

function verifyMultiIDsCustomClauseGroupQueryMiss(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    const expQuery = buildQuery({
      tableName: "users",
      fields: ["id", "first_name", "deleted_at"],
      clause: clause.And(
        clause.Eq("id", ids[idx]),
        clause.Eq("deleted_at", null),
      ),
    });
    expect(log).toStrictEqual({
      query: expQuery,
      values: [ids[idx]],
    });
  });
}

function verifyMultiIDsCacheHit(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);

  ids.forEach((id, idx) => {
    expect(ml.logs[idx]).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(id),
      tableName: "users",
    });
  });
}
