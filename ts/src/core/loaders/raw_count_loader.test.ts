import { cacheDiagnosticKey } from "../cache_utils";
import { RawCountLoader, RawCountLoaderFactory } from "./raw_count_loader";
import { v4 as uuidv4 } from "uuid";

import { TestContext } from "../../testutils/context/test_context";
import { setLogLevels } from "../logger";
import { MockLogs } from "../../testutils/mock_log";
import { ID } from "../base";
import { getLoaderMaxBatchSize, setLoaderMaxBatchSize } from "./loader";
import DB, { Dialect } from "../db";
import { buildQuery } from "../query_impl";
import * as clause from "../clause";
import { setupSqlite, TempDB } from "../../testutils/db/temp_db";
import {
  FakeContact,
  getCompleteClause,
} from "../../testutils/fake_data/index";
import {
  createAllContacts,
  createAllEvents,
  setupTempDB,
  tempDBTables,
} from "../../testutils/fake_data/test_helpers";
import { clear } from "jest-date-mock";

const ml = new MockLogs();

const fakeContactsLoader = new RawCountLoaderFactory({
  tableName: "fake_contacts",
  groupCol: "user_id",
});

const getNewLoader = (context: boolean = true) => {
  return fakeContactsLoader.createLoader(
    context ? new TestContext() : undefined,
  );
};

describe("postgres", () => {
  let tdb: TempDB;

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();

    tdb = await setupTempDB();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
    await tdb.afterAll();
  });
  test("matches PostgreSQL UUID spellings while keeping text groups case-sensitive", async () => {
    const id = "a03135b7-9f8d-4b3f-81f1-b968d90f1940";
    const upper = id.toUpperCase();
    const pool = DB.getInstance().getPool();
    await pool.query("CREATE TABLE count_groups (owner_id uuid, label text)");
    await pool.query(
      "INSERT INTO count_groups VALUES ($1, $2), ($1, $3), ($1, $3)",
      [id, id, upper],
    );
    const counts = (groupCol: string, keys: string[], groupColType?: string) => {
      const loader = new RawCountLoaderFactory({
        tableName: "count_groups",
        groupCol,
        groupColType,
      }).createLoader(new TestContext());
      return Promise.all(keys.map((key) => loader.load(key)));
    };
    ml.clear();
    expect(await counts("owner_id", [upper, uuidv4()])).toEqual([3, 0]);
    expect(await counts("owner_id", [id, upper, id.replace(/-/g, "")])).toEqual(
      [3, 3, 3],
    );
    expect(await counts("label", [id, upper, id.replace(/-/g, "")])).toEqual([
      1, 2, 0,
    ]);
    expect(
      await counts("count_groups.owner_id", [id, uuidv4()], "uuid"),
    ).toEqual([3, 0]);
    expect(
      ml.logs.filter((l) => l.query?.includes("FROM count_groups")),
    ).toHaveLength(4);
  });
  commonTests();
});

describe("sqlite", () => {
  setupSqlite(`sqlite:///raw_count_loader.db`, tempDBTables);

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();
  });

  beforeEach(async () => {
    ml.clear();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
  });

  test("SQLite positional counts use the configured batch size with filters", async () => {
    const [user, [contact]] = await createAllContacts({ slice: 1 });
    const factory = new RawCountLoaderFactory({
      tableName: "fake_contacts",
      groupCol: "user_id",
      clause: clause.Eq("id", contact.id),
    });
    const missing = Array.from({ length: 999 }, () => uuidv4());
    const ids = [...missing, user.id];
    const expected = [...missing.map(() => 0), 1];
    const check = async (queries: number) => {
      const loader = factory.createLoader(new TestContext());
      ml.clear();
      const counts = await Promise.all(ids.map((id) => loader.load(id)));
      expect(counts).toEqual(expected);
      expect(ml.logs.filter((l) => l.query)).toHaveLength(queries);
    };
    const previous = getLoaderMaxBatchSize();
    try {
      await check(1);
      setLoaderMaxBatchSize(500);
      await check(2);
    } finally {
      setLoaderMaxBatchSize(previous);
    }
  });

  commonTests();
});

function commonTests() {
  test("grouped counts match input positions using the column's equality", async () => {
    const postgres = DB.getDialect() === Dialect.Postgres;
    const pool = DB.getInstance().getPool();
    if (postgres) {
      await pool.query("CREATE EXTENSION IF NOT EXISTS citext");
    }
    const type = postgres ? "citext" : "TEXT COLLATE NOCASE";
    await pool.query(`CREATE TABLE roles (id ${type} PRIMARY KEY)`);
    await pool.query(
      `CREATE TABLE permissions (role_id ${type} REFERENCES roles(id), active integer)`,
    );
    await pool.query("INSERT INTO roles VALUES ('Admin'), ('Editor')");
    await pool.query(
      "INSERT INTO permissions VALUES ('admin', 1), ('Admin', 0), ('Editor', 1), ('editor', 1)",
    );
    const loader = new RawCountLoaderFactory({
      tableName: "permissions",
      groupCol: "role_id",
      clause: clause.Eq("active", 1),
    }).createLoader(new TestContext());
    ml.clear();
    const keys = ["Admin", "Editor", "ADMIN", "missing", "editor"];
    expect(await Promise.all(keys.map((key) => loader.load(key)))).toEqual([
      1, 2, 1, 0, 2,
    ]);
    expect(
      ml.logs.filter((l) => l.query?.includes("FROM permissions")),
    ).toHaveLength(1);
  });

  test("UUID-shaped keys still honor the collation of a custom column", async () => {
    const postgres = DB.getDialect() === Dialect.Postgres;
    const pool = DB.getInstance().getPool();
    if (postgres) {
      await pool.query("CREATE EXTENSION IF NOT EXISTS citext");
    }
    const type = postgres ? "citext" : "TEXT COLLATE NOCASE";
    await pool.query(`CREATE TABLE custom_edges (id1 ${type})`);
    const id = "a03135b7-9f8d-4b3f-81f1-b968d90f1940";
    await pool.query(
      `INSERT INTO custom_edges VALUES (${postgres ? "$1" : "?"})`,
      [id.toUpperCase()],
    );
    const loader = new RawCountLoaderFactory({
      tableName: "custom_edges",
      groupCol: "id1",
    }).createLoader(new TestContext());
    ml.clear();
    expect(await Promise.all([loader.load(uuidv4()), loader.load(id)])).toEqual([
      0, 1,
    ]);
    expect(ml.logs.filter((log) => log.query)).toHaveLength(1);
  });

  test("large grouped counts infer the type of non-UUID columns", async () => {
    const [_, [contact]] = await createAllContacts({ slice: 1 });
    const loader = new RawCountLoaderFactory({
      tableName: "fake_contacts",
      groupCol: "email_address",
    }).createLoader(new TestContext());
    const emails = Array.from(
      { length: 80 },
      (_, i) => `absent-${i}@example.com`,
    );
    const counts = await Promise.all(
      [contact.emailAddress, ...emails].map((key) => loader.load(key)),
    );
    expect(counts).toEqual([1, ...emails.map(() => 0)]);
  });

  test("with context. cache hit. single id", async () => {
    const [user, contacts] = await createAllContacts();
    // clear post creation
    ml.clear();

    const loader = getNewLoader();
    const count = await loader.load(user.id);
    expect(count).toBe(contacts.length);

    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", user.id),
      }),
      values: [user.id],
    });

    const count2 = await loader.load(user.id);
    expect(count2).toBe(count);

    // cache hit
    expect(ml.logs.length).toBe(2);
    // This is not the best
    expect(ml.logs[1]).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(user.id),
      tableName: "fake_contacts",
    });

    ml.verifyNoErrors();
  });

  test("with context. cache miss. single id", async () => {
    const id = uuidv4();

    const loader = getNewLoader();
    const count = await loader.load(id);
    expect(count).toBe(0);

    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", id),
      }),
      values: [id],
    });

    const count2 = await loader.load(id);
    expect(count2).toBe(0);

    // cache hit
    expect(ml.logs.length).toBe(2);
    // This is not the best
    expect(ml.logs[1]).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(id),
      tableName: "fake_contacts",
    });
    ml.verifyNoErrors();
  });

  test("without context. cache hit. single id", async () => {
    const [user, contacts] = await createAllContacts();
    // clear post creation
    ml.clear();

    const loader = getNewLoader(false);
    const count = await loader.load(user.id);
    expect(count).toBe(contacts.length);

    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", user.id),
      }),
      values: [user.id],
    });

    const count2 = await loader.load(user.id);
    expect(count2).toBe(count);

    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", user.id),
      }),
      values: [user.id],
    });
    ml.verifyNoErrors();
  });

  test("without context. cache miss. single id", async () => {
    const id = uuidv4();

    const loader = getNewLoader(false);
    const count = await loader.load(id);
    expect(count).toBe(0);

    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", id),
      }),
      values: [id],
    });

    const count2 = await loader.load(id);
    expect(count2).toBe(0);

    expect(ml.logs.length).toBe(2);
    expect(ml.logs[1]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", id),
      }),
      values: [id],
    });
    ml.verifyNoErrors();
  });

  test("with context. cache hit. multi -ids", async () => {
    await testMultiQueryDataAvail(
      getNewLoader,
      verifyGroupedQuery,
      verifyGroupedCacheHit,
    );
  });

  test("without context. cache hit. multi -ids", async () => {
    await testMultiQueryDataAvail(
      () => getNewLoader(false),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  test("with context. cache miss. multi -ids", async () => {
    await testMultiQueryNoData(
      getNewLoader,
      verifyGroupedQuery,
      verifyGroupedCacheHit,
    );
  });

  test("without context. cache miss. multi -ids", async () => {
    await testMultiQueryNoData(
      () => getNewLoader(false),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  // assoc_edge_loader is testing clause being passed
  // so all we need is just the no groupCol path

  describe("no group col", () => {
    // we get 7 back because we're looking at a week
    const DAYS = 7;
    const HOW_MANY = 10;
    // every 24 hours
    const INTERVAL = 24 * 60 * 60 * 1000;

    const getNonGroupableLoader = (id: ID, context: boolean = true) => {
      // unclear if there's benefit of using factory here but we're consistent with API access patterns this way
      const fakeEventsLoaderFactory = new RawCountLoaderFactory({
        tableName: "fake_events",
        clause: getCompleteClause(id),
      });
      return fakeEventsLoaderFactory.createLoader(
        context ? new TestContext() : undefined,
      );
    };

    test("single id. with context", async () => {
      clear();
      const [user] = await createAllEvents({
        howMany: HOW_MANY,
        interval: INTERVAL,
      });
      await createAllEvents({ howMany: 5, interval: INTERVAL });

      ml.clear();

      const loader = getNonGroupableLoader(user.id);

      const count = await loader.load(user.id);
      expect(count).toEqual(DAYS);
      expect(ml.logs.length).toBe(1);
      expect(ml.logs[0].query).toEqual(
        buildQuery({
          tableName: "fake_events",
          fields: ["count(1) as count"],
          clause: getCompleteClause(user.id),
        }),
      );
      expect(ml.logs[0].values.length).toBe(3);

      const count2 = await loader.load(user.id);
      expect(count2).toEqual(count);
      expect(ml.logs.length).toBe(2);
      expect(ml.logs[1].tableName).toBe("fake_events");
      expect(ml.logs[1]["cache-hit"]).toBeDefined();
    });

    test("multi- id. with context", async () => {
      const [user] = await createAllEvents({
        howMany: HOW_MANY,
        interval: INTERVAL,
      });
      //reset day
      clear();
      const [user2] = await createAllEvents({ howMany: 5, interval: INTERVAL });

      ml.clear();

      // have to use different loaders...
      const [count, count2] = await Promise.all(
        [user, user2].map((a) => getNonGroupableLoader(a.id).load(a.id)),
      );
      expect(count).toEqual(DAYS);
      expect(count2).toBe(5);
      expect(ml.logs.length).toBe(2);
      // same query, different values
      expect(ml.logs[0].query).toBe(ml.logs[1].query);
    });
  });

  test("lad API", async () => {
    const [user, contacts] = await createAllContacts();

    const loader = new RawCountLoaderFactory(
      FakeContact.loaderOptions(),
      "user_id",
    ).createLoader(new TestContext());

    // clear post creation
    ml.clear();

    const count = await loader.load(user.id);
    expect(count).toBe(contacts.length);

    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toStrictEqual({
      query: buildQuery({
        tableName: "fake_contacts",
        fields: ["count(1) as count"],
        clause: clause.Eq("user_id", user.id),
      }),
      values: [user.id],
    });
  });
}

async function testMultiQueryDataAvail(
  loaderFn: () => RawCountLoader<ID>,
  verifyPostFirstQuery: (ids: ID[]) => void,
  verifyPostSecondQuery: (ids: ID[]) => void,
) {
  const m = new Map<ID, FakeContact[]>();
  const ids: ID[] = [];

  await Promise.all(
    [1, 2, 3, 4, 5].map(async (count, idx) => {
      const [user, contacts] = await createAllContacts({ slice: count });

      m.set(user.id, contacts);
      ids[idx] = user.id;
    }),
  );

  ml.clear();

  const loader = loaderFn();

  const counts = await Promise.all(ids.map(async (id) => loader.load(id)));
  for (let i = 0; i < ids.length; i++) {
    expect(
      counts[i],
      `count for idx ${i} for id ${ids[0]} was not as expected`,
    ).toBe(m.get(ids[i])?.length);
  }

  verifyPostFirstQuery(ids);

  // clear the logs
  ml.clear();
  // re-load
  const counts2 = await Promise.all(ids.map(async (id) => loader.load(id)));
  for (let i = 0; i < ids.length; i++) {
    expect(
      counts2[i],
      `count for idx ${i} for id ${ids[0]} was not as expected`,
    ).toBe(m.get(ids[i])?.length);
  }

  verifyPostSecondQuery(ids);
}

async function testMultiQueryNoData(
  loaderFn: () => RawCountLoader<ID>,
  verifyPostFirstQuery: (ids: ID[]) => void,
  verifyPostSecondQuery: (ids: ID[]) => void,
) {
  const ids = [uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4()];

  const loader = loaderFn();

  const counts = await Promise.all(ids.map(async (id) => loader.load(id)));
  expect(counts).toStrictEqual([0, 0, 0, 0, 0]);

  verifyPostFirstQuery(ids);

  // clear the logs
  ml.clear();
  // re-load
  const counts2 = await Promise.all(ids.map(async (id) => loader.load(id)));
  expect(counts2).toStrictEqual([0, 0, 0, 0, 0]);

  verifyPostSecondQuery(ids);
}

function verifyGroupedQuery(ids: ID[]) {
  // loader, we combine the query...
  const expQuery = buildQuery({
    tableName: "fake_contacts",
    fields: ["count(1) as count", "user_id as group_key"],
    clause: clause.UuidIn("user_id", ids),
    groupby: "user_id",
  });
  expect(ml.logs.length).toBe(1);
  expect(ml.logs[0].query).toContain(expQuery);
  expect(ml.logs[0].query).toContain(
    "JOIN __ent_inputs ON group_key = input_key",
  );
  expect(ml.logs[0].values).toEqual([
    ...ids,
    ...(DB.getDialect() === Dialect.SQLite ? ids : []),
  ]);
}

function verifyGroupedCacheHit(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);
  // cache hit for each id
  ml.logs.forEach((log, idx) => {
    expect(log).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(ids[idx]),
      tableName: "fake_contacts",
    });
  });
}

function verifyMultiCountQueryCacheMiss(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    const expQuery = buildQuery({
      tableName: "fake_contacts",
      fields: ["count(1) as count"],
      clause: clause.Eq("user_id", ids[idx]),
    });
    expect(log).toStrictEqual({
      query: expQuery,
      values: [ids[idx]],
    });
  });
}
