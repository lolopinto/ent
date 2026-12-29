import { cacheDiagnosticKey } from "../cache_utils";
import { v4 as uuidv4 } from "uuid";

import { EdgeOperation } from "../../action/operations";
import DB, { Dialect } from "../db";
import { TestContext } from "../../testutils/context/test_context";
import { setLogLevels } from "../logger";
import { MockLogs } from "../../testutils/mock_log";
import {
  AssocEdge,
  getDefaultLimit,
  loadEdgeForID2,
  loadUniqueEdge,
} from "../ent";
import {
  AllowIfEdgeExistsRule,
  AllowIfViewerInboundEdgeExistsRule,
  AlwaysDenyPrivacyPolicy,
} from "../privacy";
import { UserToContactsQuery } from "../../testutils/fake_data/user_query";
import {
  getLoaderCacheMaxEntries,
  getLoaderMaxBatchSize,
  setLoaderCacheMaxEntries,
  setLoaderMaxBatchSize,
} from "./loader";
import { getContextCacheKey } from "../context";
import { buildQuery, OrderBy } from "../query_impl";
import {
  clearGlobalSchema,
  setGlobalSchema,
  __hasGlobalSchema,
} from "../global_schema";
import * as clause from "../clause";

import {
  Allow,
  Skip,
  Context,
  EdgeQueryableDataOptions,
  ID,
  Loader,
  WriteOperation,
} from "../base";
import { setupSqlite, TempDB } from "../../testutils/db/temp_db";
import {
  FakeUser,
  FakeContact,
  EdgeType,
  FakeUserSchema,
  NodeType,
  CustomEdge,
} from "../../testutils/fake_data/index";
import {
  createAllContacts,
  createPostgresFilterContacts,
  setupTempDB,
  tempDBTables,
  verifyUserToContactEdges,
  createEdges,
  createTestUser,
  addEdge,
} from "../../testutils/fake_data/test_helpers";

import {
  AssocDirectEdgeLoader,
  AssocEdgeLoaderFactory,
  AssocLoader,
} from "./assoc_edge_loader";
import { testEdgeGlobalSchema } from "../../testutils/test_edge_global_schema";
import { SimpleAction } from "../../testutils/builder";
import { convertDate } from "../convert";
import { DateTime } from "luxon";

const ml = new MockLogs();

let ctx: TestContext;

const userToContactsLoader = new AssocEdgeLoaderFactory(
  EdgeType.UserToContacts,
  AssocEdge,
);

const userToContactsCustomLoader = new AssocEdgeLoaderFactory(
  EdgeType.UserToContacts,
  CustomEdge,
);

const userToFollowingCustomLoader = new AssocEdgeLoaderFactory(
  EdgeType.UserToFollowing,
  CustomEdge,
);

const getNewContactsLoader = (context: boolean = true) => {
  return userToContactsLoader.createLoader(context ? ctx : undefined);
};

const getConfigurableContactsLoader = (
  context: boolean,
  options: EdgeQueryableDataOptions,
) => {
  return userToContactsCustomLoader.createConfigurableLoader(
    options,
    context ? ctx : undefined,
  );
};

const getConfigurableFollowingLoader = (
  context: boolean,
  options: EdgeQueryableDataOptions,
) => {
  return userToFollowingCustomLoader.createConfigurableLoader(
    options,
    context ? ctx : undefined,
  );
};

describe("postgres", () => {
  let tdb: TempDB;

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();

    tdb = await setupTempDB();
  });

  beforeEach(() => {
    // reset context for each test
    ctx = new TestContext();
  });

  for (const filter of ["jsonPath", "array"] as const) {
    test(`point lookups isolate ${filter} filters in either order`, async () => {
      const [a, b] = await createPostgresFilterContacts(ctx, "edges");
      const read = async (source: typeof a, predicate = source[filter]) => {
        const loader = getConfigurableContactsLoader(true, { clause: predicate });
        const edge = await loader.loadEdgeForID2(source.user.id, source.contact.id);
        return edge?.id2;
      };
      for (const [first, second] of [[a, b], [b, a]]) {
        for (const concurrent of [false, true]) {
          ctx.cache.reset();
          const hits = concurrent
            ? await Promise.all([read(first), read(second)])
            : [await read(first), await read(second)];
          expect(hits).toEqual([first.contact.id, second.contact.id]);
          expect(await read(first, second[filter])).toBeUndefined();
          expect(await read(second, first[filter])).toBeUndefined();
        }
      }
    });
  }

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
    await tdb.afterAll();
  });
  test("maps Postgres UUIDs back to the spelling used by each caller", async () => {
    const [user, [a]] = await createAllContacts({ ctx, slice: 1 });
    const [other, [b]] = await createAllContacts({ ctx, slice: 1 });
    const loader = getNewContactsLoader();
    const upper = String(user.id).toUpperCase();
    const compact = String(a.id).replace(/-/g, "");
    const braced = `{${user.id}}`;
    // PostgreSQL also accepts hyphens after any group of four hex digits.
    const regrouped = compact.replace(/^(.{4})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    const missing = uuidv4();
    const pairs = () =>
      Promise.all([
        loader.loadEdgeForID2(upper, compact),
        loader.loadEdgeForID2(user.id, regrouped),
        loader.loadEdgeForID2(user.id, a.id),
        loader.loadEdgeForID2(other.id, b.id),
        loader.loadEdgeForID2(braced, missing),
      ]);
    const unique = () =>
      Promise.all(
        [braced, user.id, missing].map((id1) =>
          loadUniqueEdge({ id1, edgeType: EdgeType.UserToContacts, context: ctx }),
        ),
      );

    ml.clear();
    for (let i = 0; i < 2; i++) {
      expect((await pairs()).map((edge) => edge?.id2)).toEqual([
        a.id,
        a.id,
        a.id,
        b.id,
        undefined,
      ]);
      expect((await unique()).map((edge) => edge?.id2)).toEqual([
        a.id,
        a.id,
        undefined,
      ]);
    }
    expect(
      ml.logs.filter((l) => l.query?.includes("FROM user_to_contacts_table")),
    ).toHaveLength(2);
  });

  test("a non-unique result does not poison other unique lookups or cache a miss", async () => {
    const [user] = await createAllContacts({ ctx, slice: 2 });
    const [other, [contact]] = await createAllContacts({ ctx, slice: 1 });
    const read = (id1: ID) =>
      loadUniqueEdge({ id1, edgeType: EdgeType.UserToContacts, context: ctx });
    ml.clear();
    const [invalid, valid] = await Promise.all([read(user.id), read(other.id)]);
    expect(invalid).toBeNull();
    expect(valid?.id2).toBe(contact.id);
    expect(await read(user.id)).toBeNull();
    expect(ml.errors).toHaveLength(2);
  });

  commonTests();
});

describe("postgres global", () => {
  let tdb: TempDB;

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();
    setGlobalSchema(testEdgeGlobalSchema);

    tdb = await setupTempDB(true);
  });

  beforeEach(() => {
    // reset context for each test
    ctx = new TestContext();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
    await tdb.afterAll();
    clearGlobalSchema();
  });
  commonTests();
  globalTests();
});

describe("sqlite", () => {
  setupSqlite(`sqlite:///assoc_edge_loader.db`, tempDBTables, {});

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    ml.mock();
  });

  beforeEach(async () => {
    // reset context for each test
    ctx = new TestContext();
    await createEdges();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
  });

  test("SQLite preserves different spellings of UUID-shaped text IDs", async () => {
    const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
    const loader = getNewContactsLoader();
    const compact = String(contact.id).replace(/-/g, "");
    ml.clear();
    const edges = await Promise.all([
      loader.loadEdgeForID2(user.id, contact.id),
      loader.loadEdgeForID2(user.id, compact),
      loader.loadEdgeForID2(`{${user.id}}`, contact.id),
    ]);
    expect(edges.map((e) => e?.id2)).toEqual([contact.id, undefined, undefined]);
    expect(await loader.loadEdgeForID2(user.id, compact)).toBeUndefined();
    expect(
      ml.logs.filter((l) => l.query?.includes("FROM user_to_contacts_table")),
    ).toHaveLength(1);
  });

  test.each(["source", "destination", "unique", "mixed", "numeric"])(
    "1,000 SQLite lookups use one statement for %s keys",
    async (shape) => {
      const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
      const loader = getNewContactsLoader();
      const ids = Array.from({ length: 999 }, (_, i) =>
        shape === "numeric" ? i : uuidv4(),
      );
      const read = () =>
        Promise.all(
          [...ids, user.id].map((id) => {
            if (shape === "unique") {
              return loadUniqueEdge({
                id1: id,
                edgeType: EdgeType.UserToContacts,
                context: ctx,
              });
            }
            const id1 = shape === "source" ? user.id : id;
            const id2 =
              shape === "destination" || id === user.id ? contact.id : id;
            return loader.loadEdgeForID2(id1, id2);
          }),
        );

      ml.clear();
      const edges = await read();
      expect(edges.slice(0, -1).every((edge) => !edge)).toBe(true);
      expect(edges[999]?.id2).toBe(contact.id);
      expect(await read()).toEqual(edges);
      const queries = ml.logs.filter((l) =>
        l.query?.includes("FROM user_to_contacts_table"),
      );
      expect(queries.length).toBe(1);
      const joined = shape === "mixed" || shape === "numeric";
      expect(queries[0].query).toContain(joined ? "VALUES" : " IN ");
    },
  );

  test("point batches distinguish numeric filters from text filters", async () => {
    const [user, [a, b]] = await createAllContacts({ ctx, slice: 2 });
    DB.getInstance().getSQLiteClient().execSync(
      "UPDATE user_to_contacts_table SET data = '1' WHERE id1 = ?",
      [user.id],
    );
    const read = (id2: ID, value: string | number) =>
      getConfigurableContactsLoader(true, {
        clause: clause.Eq("data", value),
      }).loadEdgeForID2(user.id, id2);
    for (const reverse of [false, true]) {
      ctx.cache.reset();
      const numeric = () => read(a.id, 1);
      const text = () => read(b.id, "1");
      const results = await Promise.all(
        reverse ? [text(), numeric()] : [numeric(), text()],
      );
      expect(results.map((edge) => edge?.id2)).toEqual(
        reverse ? [b.id, undefined] : [undefined, b.id],
      );
      expect(await read(a.id, "1")).toBeDefined();
      expect(await read(b.id, 1)).toBeUndefined();
    }
  });

  test("numeric edge IDs preserve SQLite binding for pairs, unique edges and privacy", async () => {
    const edgeType = EdgeType.UserToContacts;
    const db = DB.getInstance().getSQLiteClient();
    const add = async (id1: ID, id2: ID) => {
      const user = new FakeUser(ctx.viewer, {
        id: id1,
        created_at: new Date(),
        updated_at: new Date(),
      });
      const action = new SimpleAction(
        ctx.viewer,
        FakeUserSchema,
        new Map(),
        WriteOperation.Edit,
        user,
      );
      const op = EdgeOperation.outboundEdge(
        action.builder,
        edgeType,
        id2,
        NodeType.FakeContact,
      );
      await op.preFetch(db);
      op.performWriteSync(db, ctx);
    };
    // Generated SQLite edges have TEXT IDs. The shared fake table declares
    // UUID, to which SQLite gives numeric affinity.
    db.execSync(`CREATE TEMP TABLE user_to_contacts_table (
      id1 TEXT, id1_type TEXT, edge_type TEXT, id2 TEXT, id2_type TEXT,
      time TEXT, data TEXT, PRIMARY KEY (id1, edge_type, id2)
    )`);
    try {
      await add(1, 2);
      await add(3, 4);
      await add("1", "other");

      const loader = getNewContactsLoader();
      const pairs = () =>
        Promise.all([
          loader.loadEdgeForID2(1, 2),
          loader.loadEdgeForID2(3, 4),
          loader.loadEdgeForID2("1", 2),
          loader.loadEdgeForID2("1", "other"),
          loader.loadEdgeForID2(1, "2"),
        ]);
      ml.clear();
      const results = await pairs();
      expect(results.map((e) => e?.id2)).toEqual([
        "2.0",
        "4.0",
        undefined,
        "other",
        undefined,
      ]);
      expect(await pairs()).toEqual(results);
      const unique = await Promise.all(
        [1, 3, "1"].map((id1) =>
          loadUniqueEdge({ id1, edgeType, context: ctx }),
        ),
      );
      expect(unique.map((e) => e?.id2)).toEqual(["2.0", "4.0", "other"]);
      expect(
        ml.logs.filter((l) => l.query?.includes("FROM user_to_contacts_table")),
      ).toHaveLength(2);

      ctx.cache.reset();
      const check = (id1: number, id2: number) =>
        new AllowIfEdgeExistsRule(id1, id2, edgeType).apply(ctx.viewer);
      expect(await Promise.all([check(1, 2), check(3, 4)])).toEqual([
        Allow(),
        Allow(),
      ]);
      expect(await check(1, 2)).toEqual(Allow());
    } finally {
      db.execSync("DROP TABLE temp.user_to_contacts_table");
    }
  });

  commonTests();
});

describe("sqlite global ", () => {
  setupSqlite(
    `sqlite:///assoc_edge_loader_global.db`,
    () => tempDBTables(true),
    {},
  );

  beforeAll(async () => {
    setLogLevels(["query", "error", "cache"]);
    setGlobalSchema(testEdgeGlobalSchema);

    ml.mock();
  });

  beforeEach(async () => {
    // reset context for each test
    ctx = new TestContext();
    await createEdges();
  });

  afterEach(() => {
    ml.clear();
  });

  afterAll(async () => {
    ml.restore();
    clearGlobalSchema();
  });
  commonTests();
  globalTests();
});

function commonTests() {
  test("grouped edges preserve repeated IDs evicted before dispatch", async () => {
    const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
    const previous = getLoaderCacheMaxEntries();
    try {
      setLoaderCacheMaxEntries(1);
      const loader = userToContactsLoader.createLoader(new TestContext());
      ml.clear();
      const groups = await Promise.all(
        [user.id, uuidv4(), user.id].map((id) => loader.load(id)),
      );
      expect(groups.map((group) => group.map((edge) => edge.id2))).toEqual([
        [contact.id],
        [],
        [contact.id],
      ]);
      expect(
        ml.logs.filter((entry) => entry.query?.includes("row_number()")),
      ).toHaveLength(1);
    } finally {
      setLoaderCacheMaxEntries(previous);
    }
  });

  describe("single-edge reads", () => {
    const edgeType = EdgeType.UserToContacts;
    const selects = () =>
      ml.logs.filter((l) => l.query?.includes("FROM user_to_contacts_table"));

    function expectedSelect(ids: clause.Clause) {
      const filter = clause.AndOptional(
        ids,
        clause.Eq("edge_type", edgeType),
        __hasGlobalSchema() ? clause.Eq("deleted_at", null) : undefined,
      );
      return {
        query: buildQuery({
          tableName: "user_to_contacts_table",
          fields: [
            "id1",
            "id1_type",
            "edge_type",
            "id2",
            "id2_type",
            "time",
            "data",
            ...(__hasGlobalSchema() ? ["deleted_at"] : []),
          ],
          clause: filter,
        }),
        values: filter.values(),
      };
    }

    test.each([
      true,
      false,
    ])("shares a lookup across public APIs (found = %s)", async (found) => {
      const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
      const id1 = user.id;
      const id2 = found ? contact.id : uuidv4();
      const direct = () =>
        loadEdgeForID2({ id1, id2, edgeType, context: ctx, ctr: AssocEdge });
      const loader = getConfigurableContactsLoader(true, {});
      const rule = new AllowIfEdgeExistsRule(id1, id2, edgeType);
      ml.clear();
      const [plain, custom, policy] = await Promise.all([
        direct(),
        loader.loadEdgeForID2(id1, id2),
        rule.apply(user.viewer),
      ]);
      expect(policy).toEqual(found ? Allow() : Skip());
      if (found) {
        expect(plain?.constructor).toBe(AssocEdge);
        expect(custom?.constructor).toBe(CustomEdge);
        expect(custom?.id2).toBe(id2);
      } else {
        expect(plain).toBeUndefined();
        expect(custom).toBeUndefined();
      }
      expect(
        await UserToContactsQuery.query(user.viewer, user).queryID2(id2),
      ).toEqual(plain);
      expect(await direct()).toEqual(plain);
      expect(selects()).toEqual([
        expectedSelect(clause.And(clause.Eq("id1", id1), clause.Eq("id2", id2))),
      ]);

      const uncached = getNewContactsLoader(false);
      await Promise.all([1, 2, 3].map(() => uncached.loadEdgeForID2(id1, id2)));
      expect(selects()).toHaveLength(4);
    });

    test("one viewer checks multiple destinations with one IN and caches hits and misses", async () => {
      const [user, [a, c]] = await createAllContacts({ ctx, slice: 2 });
      const [, [b]] = await createAllContacts({ ctx, slice: 1 });
      const contacts = [a, b, c];
      const rule = new AllowIfViewerInboundEdgeExistsRule(edgeType);
      const check = () =>
        Promise.all(contacts.map((contact) => rule.apply(user.viewer, contact)));

      ml.clear();
      expect(await check()).toEqual([Allow(), Skip(), Allow()]);
      expect(await check()).toEqual([Allow(), Skip(), Allow()]);
      const loader = getNewContactsLoader();
      const edges = await Promise.all(
        contacts.map((contact) => loader.loadEdgeForID2(user.id, contact.id)),
      );
      expect(edges.map((edge) => edge?.id2)).toEqual([a.id, undefined, c.id]);
      expect(selects()).toEqual([
        expectedSelect(
          clause.And(
            clause.Eq("id1", user.id),
            clause.UuidIn("id2", [a.id, b.id, c.id]),
          ),
        ),
      ]);
    });

    test("queryAllID2 batches sources and keeps missing edges out of the map", async () => {
      const [a, [contact]] = await createAllContacts({ ctx, slice: 1 });
      const b = await createTestUser({}, ctx);
      const c = await createTestUser({}, ctx);
      await addEdge(c, FakeUserSchema, edgeType, false, contact);
      ml.clear();
      const query = UserToContactsQuery.query(a.viewer, [a, b, c]);
      const edges = await query.queryAllID2(contact.id);
      expect(edges.get(a.id)?.id2).toBe(contact.id);
      expect(edges.get(c.id)?.id2).toBe(contact.id);
      expect(edges.has(b.id)).toBe(false);
      expect(
        await getNewContactsLoader().loadEdgeForID2(b.id, contact.id),
      ).toBeUndefined();
      expect(selects()).toEqual([
        expectedSelect(
          clause.And(
            clause.UuidIn("id1", [a.id, b.id, c.id]),
            clause.Eq("id2", contact.id),
          ),
        ),
      ]);

      // A warmed row cache must not bypass a new query's source policy.
      const denied = UserToContactsQuery.query(a.viewer, [a, b, c]);
      jest
        .spyOn(denied, "getPrivacyPolicy")
        .mockReturnValue(AlwaysDenyPrivacyPolicy);
      expect(await denied.queryAllID2(contact.id)).toEqual(new Map());
      expect(selects()).toHaveLength(1);
    });

    test("mixed destinations select only the requested pairs", async () => {
      const [a, [x]] = await createAllContacts({ ctx, slice: 1 });
      const [b, [y]] = await createAllContacts({ ctx, slice: 1 });
      const loader = getNewContactsLoader();
      const lookup = () =>
        Promise.all([
          loader.loadEdgeForID2(a.id, x.id),
          loader.loadEdgeForID2(b.id, y.id),
        ]);
      ml.clear();
      expect((await lookup()).map((e) => e?.id2)).toEqual([x.id, y.id]);
      expect((await lookup()).map((e) => e?.id2)).toEqual([x.id, y.id]);
      if (DB.getDialect() === Dialect.SQLite) {
        expect(selects()).toHaveLength(1);
        const [query] = selects();
        expect(query.query).toContain("VALUES (0, ?, ?), (1, ?, ?)");
        expect(query.query).toContain("id1 = p.__ent_src AND id2 = p.__ent_dst");
        expect(query.values).toEqual([a.id, x.id, b.id, y.id, edgeType]);
        return;
      }
      expect(selects()).toEqual([
        expectedSelect(
          clause.Or(
            clause.And(clause.Eq("id1", a.id), clause.Eq("id2", x.id)),
            clause.And(clause.Eq("id1", b.id), clause.Eq("id2", y.id)),
          ),
        ),
      ]);
    });

    test("batches exact pairs and separates predicates and unique reads", async () => {
      const [a, [x]] = await createAllContacts({ ctx, slice: 1 });
      const [b, [y]] = await createAllContacts({ ctx, slice: 1 });
      const loader = getNewContactsLoader();
      const readUnique = (id1: ID) =>
        loadUniqueEdge({ id1, edgeType, context: ctx });
      const filtered = getConfigurableContactsLoader(true, {
        clause: clause.Eq("id2", y.id),
      });
      const missing = uuidv4();
      ml.clear();
      const [by, ay, ax, bx, hidden, first, absent, second] = await Promise.all(
        [
          loader.loadEdgeForID2(b.id, y.id),
          loader.loadEdgeForID2(a.id, y.id),
          loader.loadEdgeForID2(a.id, x.id),
          loader.loadEdgeForID2(b.id, x.id),
          filtered.loadEdgeForID2(a.id, x.id),
          readUnique(a.id),
          readUnique(missing),
          readUnique(b.id),
        ],
      );
      expect([by?.id2, ay, ax?.id2, bx, hidden]).toEqual([
        y.id,
        undefined,
        x.id,
        undefined,
        undefined,
      ]);
      expect([first?.id2, absent, second?.id2]).toEqual([x.id, null, y.id]);
      expect(await readUnique(missing)).toBeNull();
      expect(selects()).toHaveLength(3);
      expect(selects()).toContainEqual(
        expectedSelect(clause.UuidIn("id1", [a.id, missing, b.id])),
      );
      const pairs = DB.getDialect() === Dialect.SQLite ? "VALUES" : " OR ";
      expect(selects().some((l) => l.query.includes(pairs))).toBe(true);
    });

    test("respects the configured batch limit and retries failed batches", async () => {
      const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
      const limit = getLoaderMaxBatchSize();
      setLoaderMaxBatchSize(2);
      try {
        const loader = getNewContactsLoader();
        ml.clear();
        await Promise.all(
          [contact.id, uuidv4(), uuidv4()].map((id) =>
            loader.loadEdgeForID2(user.id, id),
          ),
        );
        expect(selects()).toHaveLength(2);
        const broken = getConfigurableContactsLoader(true, {
          clause: clause.Eq("nonexistent_field", 1),
        });
        const missing = uuidv4();
        const lookup = () =>
          Promise.all([
            broken.loadEdgeForID2(user.id, contact.id),
            broken.loadEdgeForID2(user.id, missing),
          ]);
        // Native SQLite errors can originate in another Jest environment.
        const failure = {
          message: expect.stringContaining("nonexistent_field"),
        };
        await expect(lookup()).rejects.toMatchObject(failure);
        await expect(lookup()).rejects.toMatchObject(failure);
        expect(selects()).toHaveLength(4);
      } finally {
        setLoaderMaxBatchSize(limit);
      }
    });

    test("a held loader observes a new edge after caching a miss", async () => {
      const [, [contact]] = await createAllContacts({ ctx, slice: 1 });
      const user = await createTestUser({}, ctx);
      const loader = getNewContactsLoader();
      const read = () => loader.loadEdgeForID2(user.id, contact.id);
      expect(await read()).toBeUndefined();
      await addEdge(user, FakeUserSchema, edgeType, false, contact);
      expect((await read())?.id2).toBe(contact.id);
    });
  });

  describe("configurable loader cache keys", () => {
    test("defaulted options reuse the same loader", () => {
      const localCtx = new TestContext();
      const loader1 = userToContactsCustomLoader.createConfigurableLoader(
        {},
        localCtx,
      );
      const loader2 = userToContactsCustomLoader.createConfigurableLoader(
        {
          orderby: [
            {
              direction: "DESC",
              column: "time",
            },
          ],
          limit: getDefaultLimit(),
        },
        localCtx,
      );

      expect(loader1).toBe(loader2);
    });

    test("different orderby objects create different loaders", () => {
      const localCtx = new TestContext();
      const loader1 = userToContactsCustomLoader.createConfigurableLoader(
        {
          orderby: [
            {
              column: "time",
              direction: "DESC",
            },
          ],
        },
        localCtx,
      );
      const loader2 = userToContactsCustomLoader.createConfigurableLoader(
        {
          orderby: [
            {
              column: "time",
              direction: "ASC",
            },
          ],
        },
        localCtx,
      );

      expect(loader1).not.toBe(loader2);
    });
  });

  test("multi-ids. with context", async () => {
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      verifyGroupedCacheHit,
    );
  });

  test("multi-ids. with context and deletion", async () => {
    await testWithDeleteMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      (ids) => {
        // 1 query again since there was a write and should have cleared context cache
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
    );
  });

  test("multi-ids. without context", async () => {
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  test("multi-ids. without context and deletion", async () => {
    await testWithDeleteMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  test("multi-ids. with context, offset", async () => {
    await testMultiQueryDataOffset(
      (options) => getConfigurableContactsLoader(true, options),
      true,
    );
  });

  test("multi-ids. without context, offset", async () => {
    await testMultiQueryDataOffset((options) =>
      getConfigurableContactsLoader(false, options),
    );
  });

  test("multi-ids. with context different limits", async () => {
    let data = await createData();

    // initial. default limit
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      verifyGroupedCacheHit,
      undefined,
      data,
    );

    // query again with same data and same limit and it should all be cache hits
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      verifyGroupedCacheHit,
      verifyGroupedCacheHit,
      undefined,
      data,
    );

    // change slice e.g. first N and now we hit the db again

    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      verifyGroupedCacheHit,
      3,
      data,
    );

    // query for first 3 again and all hits
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      verifyGroupedCacheHit,
      verifyGroupedCacheHit,
      3,
      data,
    );

    // change slice e.g. first N and now we hit the db again
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      verifyGroupedCacheHit,
      2,
      data,
    );
  });

  test("multi-ids. with no context different limits", async () => {
    let data = await createData();

    // initial. default limit
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
      undefined,
      data,
    );

    // // query again with same data and same limit and still we refetch it all
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
      undefined,
      data,
    );

    // change slice e.g. first N and now we hit the db again
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
      3,
      data,
    );

    // refetch for 3. hit db again
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
      3,
      data,
    );

    // change slice e.g. first N and now we hit the db again
    await testMultiQueryDataAvail(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
      3,
      data,
    );
  });

  test("with context. cache hit single id", async () => {
    const [user, contacts] = await createAllContacts();
    ml.clear();
    const loader = getNewContactsLoader();
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    ml.clear();
    const edges2 = await loader.load(user.id);
    expect(edges).toStrictEqual(edges2);

    //  verifyUserToContactEdges(user, edges2, contacts.reverse());
    verifyGroupedCacheHit([user.id]);
  });

  test("with context. cache hit single id. loader function passed", async () => {
    const loader = new AssocEdgeLoaderFactory(
      EdgeType.UserToContacts,
      () => AssocEdge,
    ).createLoader(ctx);
    const [user, contacts] = await createAllContacts();
    ml.clear();
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    ml.clear();
    const edges2 = await loader.load(user.id);
    expect(edges).toStrictEqual(edges2);

    //  verifyUserToContactEdges(user, edges2, contacts.reverse());
    verifyGroupedCacheHit([user.id]);
  });

  test("with context. cache hit across loader paths", async () => {
    const [user, contacts] = await createAllContacts();
    ml.clear();
    const loader = getNewContactsLoader();
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    ml.clear();
    const directLoader = new AssocDirectEdgeLoader(
      EdgeType.UserToContacts,
      AssocEdge,
      undefined,
      ctx,
    );
    const edges2 = await directLoader.load(user.id);
    expect(edges2).toStrictEqual(edges);
    verifyDefaultContextCacheHit([user.id]);
  });

  test("without context. cache hit single id", async () => {
    const [user, contacts] = await createAllContacts();
    ml.clear();
    const loader = getNewContactsLoader(false);
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    ml.clear();
    const edges2 = await loader.load(user.id);
    expect(edges).toStrictEqual(edges2);

    //  verifyUserToContactEdges(user, edges2, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);
  });

  test("without context. cache hit single id.loader function passed", async () => {
    const [user, contacts] = await createAllContacts();
    ml.clear();
    const loader = new AssocEdgeLoaderFactory(
      EdgeType.UserToContacts,
      () => AssocEdge,
    ).createLoader();
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    ml.clear();
    const edges2 = await loader.load(user.id);
    expect(edges).toStrictEqual(edges2);

    //  verifyUserToContactEdges(user, edges2, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);
  });

  test("with context. cache miss single id", async () => {
    const id = uuidv4();
    ml.clear();
    const loader = getNewContactsLoader();
    const edges = await loader.load(id);
    expect(edges.length).toBe(0);
    verifyMultiCountQueryCacheMiss([id]);

    ml.clear();
    const edges2 = await loader.load(id);
    expect(edges).toStrictEqual(edges2);

    verifyGroupedCacheHit([id]);
  });

  test("without context. cache miss single id", async () => {
    const id = uuidv4();
    ml.clear();
    const loader = getNewContactsLoader(false);
    const edges = await loader.load(id);
    expect(edges.length).toBe(0);
    verifyMultiCountQueryCacheMiss([id]);

    ml.clear();
    const edges2 = await loader.load(id);
    expect(edges).toStrictEqual(edges2);

    verifyMultiCountQueryCacheMiss([id]);
  });

  test("a retained filtered loader observes edge deletion", async () => {
    const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
    const loader = getConfigurableContactsLoader(true, {
      clause: clause.Eq("id2", contact.id),
    });
    expect(await loader.load(user.id)).toHaveLength(1);
    const action = new SimpleAction(
      user.viewer,
      FakeUserSchema,
      new Map(),
      WriteOperation.Edit,
      user,
    );
    action.builder.orchestrator.removeOutboundEdge(
      contact.id,
      EdgeType.UserToContacts,
    );
    await action.saveX();
    expect(await loader.load(user.id)).toEqual([]);
  });

  test("the same edge type can have different constructors", async () => {
    const [user] = await createAllContacts({ ctx, slice: 1 });
    const plain = await getNewContactsLoader().load(user.id);
    const custom = await getConfigurableContactsLoader(true, {}).load(user.id);
    expect(plain[0].constructor).toBe(AssocEdge);
    expect(custom[0].constructor).toBe(CustomEdge);
  });

  test("direct loader with clause memoizes same id", async () => {
    const [user] = await createAllContacts({ ctx });
    const loader = getConfigurableContactsLoader(true, {
      clause: clause.Greater("time", new Date(0).toISOString()),
    });
    ml.clear();

    const [edges1, edges2] = await Promise.all([
      loader.load(user.id),
      loader.load(user.id),
    ]);

    ml.verifyNoErrors();
    expect(edges1.length).toBeGreaterThan(0);
    expect(edges1).toStrictEqual(edges2);
    const queryLogs = ml.logs.filter((log) => log.query);
    expect(queryLogs.length).toBe(1);
  });

  test("direct loader with clause queries different ids separately", async () => {
    const [user1] = await createAllContacts({ ctx });
    const [user2] = await createAllContacts({ ctx });
    const loader = getConfigurableContactsLoader(true, {
      clause: clause.Greater("time", new Date(0).toISOString()),
    });
    ml.clear();

    const [edges1, edges2] = await Promise.all([
      loader.load(user1.id),
      loader.load(user2.id),
    ]);

    ml.verifyNoErrors();
    expect(edges1.length).toBeGreaterThan(0);
    expect(edges2.length).toBeGreaterThan(0);
    const queryLogs = ml.logs.filter((log) => log.query);
    expect(queryLogs.length).toBe(2);
  });

  async function verifyTwoWayEdges(
    loaderFn: (opts: EdgeQueryableDataOptions) => AssocLoader<CustomEdge>,
  ) {
    const loader = loaderFn({});

    const user = await createTestUser({}, loader.context);
    let twowayIds: ID[] = [];
    for (let i = 0; i < 10; i++) {
      const user2 = await createTestUser({}, loader.context);
      await addEdge(
        user,
        FakeUserSchema,
        EdgeType.UserToFollowing,
        false,
        user2,
      );
      if (i % 2 == 0) {
        twowayIds.push(user2.id);
        await addEdge(
          user2,
          FakeUserSchema,
          EdgeType.UserToFollowing,
          false,
          user,
        );
      }
    }
    const edges = await loader.load(user.id);
    const twoWay = await loader.loadTwoWay(user.id);
    expect(twowayIds.sort()).toEqual(twoWay.map((e) => e.id2).sort());
    expect(edges.length).toBe(10);
    expect(twoWay.length).toBe(5);

    const action = new SimpleAction(
      user.viewer,
      FakeUserSchema,
      new Map(),
      WriteOperation.Edit,
      user,
    );
    let i = 0;
    ml.clear();

    twowayIds = [];
    for await (const edge of twoWay) {
      if (i % 2 === 0) {
        twowayIds.push(edge.id2);
      } else {
        action.builder.orchestrator.removeOutboundEdge(
          edge.id2,
          EdgeType.UserToFollowing,
        );
      }
      i++;
    }
    await action.saveX();

    const edges2 = await loader.load(user.id);
    const twoWay2 = await loader.loadTwoWay(user.id);

    // deleted some things here which shouldn't show up here
    expect(edges2.length).toBe(8);
    expect(twoWay2.length).toBe(3);

    expect(twowayIds.sort()).toEqual(twoWay2.map((e) => e.id2).sort());

    const hasGlobal = __hasGlobalSchema();

    const loader2 = loaderFn({
      disableTransformations: true,
    });
    const edges3 = await loader2.load(user.id);
    const twoWay3 = await loader2.loadTwoWay(user.id);
    if (!hasGlobal) {
      expect(edges3.length).toBe(8);
      expect(twoWay3.length).toBe(3);

      // same ids as second time
      expect(twoWay2.map((e) => e.id1).sort()).toEqual(
        twoWay3.map((e) => e.id1).sort(),
      );
    } else {
      expect(edges3.length).toBe(10);
      expect(twoWay3.length).toBe(5);

      // same ids as first time
      expect(twoWay.map((e) => e.id1).sort()).toEqual(
        twoWay3.map((e) => e.id1).sort(),
      );
    }
  }

  test("two way edges with context", async () => {
    await verifyTwoWayEdges((opts) =>
      getConfigurableFollowingLoader(true, opts),
    );
  });

  test("two way edges without context", async () => {
    await verifyTwoWayEdges((opts) =>
      getConfigurableFollowingLoader(false, opts),
    );
  });
}

function globalTests() {
  test("multi-ids. with context and reload with deleted", async () => {
    await testWithDeleteMultiQueryDataLoadDeleted(
      (opts) => getConfigurableContactsLoader(true, opts),
      (ids) => {
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
      (ids) => {
        // 1 query again since there was a write and should have cleared context cache
        expect(ml.logs.length).toBe(1);
        expect(ml.logs[0].query).toMatch(/^SELECT * /);
        expect(ml.logs[0].values).toEqual([...ids, EdgeType.UserToContacts]);
      },
    );
  });

  test("multi-ids. without context and reload with deleted", async () => {
    await testWithDeleteMultiQueryDataLoadDeleted(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  test("single id. with context and reload with deleted", async () => {
    await testWithDeleteSingleQueryDataLoadDeleted(
      (opts) => getConfigurableContactsLoader(true, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  test("single id. without context and reload with deleted", async () => {
    await testWithDeleteSingleQueryDataLoadDeleted(
      (opts) => getConfigurableContactsLoader(false, opts),
      verifyMultiCountQueryCacheMiss,
      verifyMultiCountQueryCacheMiss,
    );
  });

  async function verifyLoadID2(
    loaderFn: (opts: EdgeQueryableDataOptions) => AssocLoader<CustomEdge>,
  ) {
    const [user, contacts] = await createAllContacts({
      ctx,
    });
    ml.clear();
    const loader = loaderFn({});
    const edges = await loader.load(user.id);
    verifyUserToContactEdges(user, edges, contacts.reverse());
    verifyMultiCountQueryCacheMiss([user.id]);

    const action = new SimpleAction(
      user.viewer,
      FakeUserSchema,
      new Map(),
      WriteOperation.Edit,
      user,
    );

    const id2Edge = await loader.loadEdgeForID2(user.id, edges[0].id2);
    expect(id2Edge).toStrictEqual(edges[0]);

    // delete edges
    for (const edge of edges) {
      expect(edge.deleted_at).toBeNull();
      action.builder.orchestrator.removeOutboundEdge(
        edge.id2,
        EdgeType.UserToContacts,
      );
    }
    await action.saveX();
    ml.clear();

    const loader2 = loaderFn({
      disableTransformations: true,
    });

    const id2Edge2 = await loader2.loadEdgeForID2(user.id, edges[0].id2);
    expect(id2Edge2).toBeDefined();
    expect(DateTime.fromJSDate(convertDate(id2Edge2!.deleted_at)).isValid).toBe(
      true,
    );

    // without transformation, returns nothing
    const id2Edge3 = await loader.loadEdgeForID2(user.id, edges[0].id2);
    expect(id2Edge3).toBeUndefined();
  }

  test("load id2 with context", async () => {
    await verifyLoadID2((opts) => getConfigurableContactsLoader(true, opts));
  });

  test("load id2 without context", async () => {
    await verifyLoadID2((opts) => getConfigurableContactsLoader(false, opts));
  });
}

interface createdData {
  m: Map<ID, FakeContact[]>;
  ids: ID[];
  users: FakeUser[];
}

async function createData(context?: Context): Promise<createdData> {
  const m = new Map<ID, FakeContact[]>();
  const ids: ID[] = [];
  const users: FakeUser[] = [];

  await Promise.all(
    [1, 2, 3, 4, 5].map(async (count, idx) => {
      let [user, contacts] = await createAllContacts({
        slice: count,
        ctx: context,
      });

      m.set(user.id, contacts.reverse());
      ids[idx] = user.id;
      users[idx] = user;
    }),
  );
  return { m, ids, users };
}

async function testMultiQueryDataAvail(
  loaderFn: (opts: EdgeQueryableDataOptions) => Loader<ID, AssocEdge[]>,
  verifyPostFirstQuery: (ids: ID[], slice?: number) => void,
  verifyPostSecondQuery: (ids: ID[], slice?: number) => void,
  slice?: number,
  data?: createdData,
) {
  // TODO this needs to be done prior to the JS event loop
  // need to make this work for scenarios where the loader is created in same loop

  // TODOOO
  const loader = loaderFn({
    limit: slice,
  });

  if (!data) {
    data = await createData(loader.context);
  }
  let { m, ids, users } = data;

  // clear post creation
  ml.clear();

  const edges = await Promise.all(ids.map(async (id) => loader.load(id)));
  ml.verifyNoErrors();

  verifyGroupedData(ids, users, edges, m, slice);

  verifyPostFirstQuery(ids, slice);

  ml.clear();

  // reload data
  const edges2 = await Promise.all(ids.map(async (id) => loader.load(id)));

  //verifyGroupedData(ids, users, edges2, m);
  // same data
  expect(edges).toStrictEqual(edges2);

  verifyPostSecondQuery(ids, slice);
}

async function testWithDeleteMultiQueryDataAvail(
  loaderFn: (opts: EdgeQueryableDataOptions) => Loader<ID, AssocEdge[]>,
  verifyPostFirstQuery: (ids: ID[], slice?: number) => void,
  verifyPostSecondQuery: (ids: ID[], slice?: number) => void,
  slice?: number,
  data?: createdData,
) {
  // TODO this needs to be done prior to the JS event loop
  // need to make this work for scenarios where the loader is created in same loop
  const loader = loaderFn({
    limit: slice,
  });

  if (!data) {
    data = await createData(loader.context);
  }
  let { m, ids, users } = data;

  // clear post creation
  ml.clear();

  const edges = await Promise.all(ids.map(async (id) => loader.load(id)));
  ml.verifyNoErrors();

  verifyGroupedData(ids, users, edges, m, slice);

  verifyPostFirstQuery(ids, slice);

  // delete
  const userToDelete = data.users[0];
  const action = new SimpleAction(
    userToDelete.viewer,
    FakeUserSchema,
    new Map(),
    WriteOperation.Edit,
    userToDelete,
  );
  for (const edge of edges[0]) {
    action.builder.orchestrator.removeOutboundEdge(
      edge.id2,
      EdgeType.UserToContacts,
    );
  }
  await action.saveX();
  ml.clear();

  // reload data
  const edges2 = await Promise.all(ids.map(async (id) => loader.load(id)));

  // deleted everything
  // verify data is as expected
  m.set(userToDelete.id, []);

  verifyGroupedData(ids, users, edges2, m);

  verifyPostSecondQuery(ids, slice);
}

async function testWithDeleteMultiQueryDataLoadDeleted(
  loaderFn: (opts: EdgeQueryableDataOptions) => Loader<ID, CustomEdge[]>,
  verifyPostFirstQuery: (ids: ID[], slice?: number) => void,
  verifyPostSecondQuery: (
    ids: ID[],
    slice?: number,
    disableTransformations?: boolean,
  ) => void,
) {
  // TODO this needs to be done prior to the JS event loop
  // need to make this work for scenarios where the loader is created in same loop
  const loader = loaderFn({});
  const data = await createData(loader.context);
  let { m, ids, users } = data;

  // clear post creation
  ml.clear();

  const edges = await Promise.all(ids.map(async (id) => loader.load(id)));
  ml.verifyNoErrors();

  verifyGroupedData(ids, users, edges, m);

  verifyPostFirstQuery(ids);

  // delete
  const userToDelete = data.users[data.users.length - 1];
  const action = new SimpleAction(
    userToDelete.viewer,
    FakeUserSchema,
    new Map(),
    WriteOperation.Edit,
    userToDelete,
  );

  // delete edges of last one
  for (const edge of edges[edges.length - 1]) {
    action.builder.orchestrator.removeOutboundEdge(
      edge.id2,
      EdgeType.UserToContacts,
    );
  }
  await action.saveX();
  ml.clear();

  const loader2 = loaderFn({
    disableTransformations: true,
  });
  // reload data
  const edges2 = await Promise.all(ids.map(async (id) => loader2.load(id)));

  verifyGroupedData(ids, users, edges2, m);

  // verify deleted_at = null for these ids
  for (const edge of edges2[edges.length - 1]) {
    expect(DateTime.fromJSDate(convertDate(edge.deleted_at)).isValid).toBe(
      true,
    );
  }

  // flag disableTransformations
  verifyPostSecondQuery(ids, undefined, true);
}

async function testWithDeleteSingleQueryDataLoadDeleted(
  loaderFn: (opts: EdgeQueryableDataOptions) => Loader<ID, CustomEdge[]>,
  verifyPostFirstQuery: (ids: ID[], slice?: number) => void,
  verifyPostSecondQuery: (
    ids: ID[],
    slice?: number,
    disableTransformations?: boolean,
  ) => void,
) {
  const loader = loaderFn({});
  const [user, contacts] = await createAllContacts({ ctx: loader.context });
  ml.clear();
  const edges = await loader.load(user.id);
  verifyUserToContactEdges(user, edges, contacts.reverse());
  verifyPostFirstQuery([user.id]);

  const action = new SimpleAction(
    user.viewer,
    FakeUserSchema,
    new Map(),
    WriteOperation.Edit,
    user,
  );

  // delete edges
  for (const edge of edges) {
    expect(edge.deleted_at).toBeNull();
    action.builder.orchestrator.removeOutboundEdge(
      edge.id2,
      EdgeType.UserToContacts,
    );
  }
  await action.saveX();
  ml.clear();

  const loader2 = getConfigurableContactsLoader(true, {
    disableTransformations: true,
  });

  const edges2 = await loader2.load(user.id);

  for (const edge of edges2) {
    expect(DateTime.fromJSDate(convertDate(edge.deleted_at)).isValid).toBe(
      true,
    );
  }
  verifyUserToContactEdges(user, edges2, contacts);
  verifyPostSecondQuery([user.id], undefined, true);

  // without disableTransformations, returns []
  const edges3 = await loader.load(user.id);
  expect(edges3).toEqual([]);
}

async function testMultiQueryDataOffset(
  loaderFn: (opts: EdgeQueryableDataOptions) => Loader<ID, AssocEdge[]>,
  context?: boolean,
) {
  const { m, ids, users } = await createData();

  // clear post creation
  ml.clear();

  const edges = await Promise.all(
    ids.map(async (id) => {
      const contacts = m.get(id) || [];
      const options = {
        // how an offset query works
        // we don't (currently) test greater than but it's the same thing...
        clause: clause.Less("time", contacts[0].createdAt.toISOString()),
        limit: 1,
      };

      const loader = loaderFn(options);
      return loader.load(id);
    }),
  );
  ml.verifyNoErrors();

  // we get one edge for each that returned (other than the one with just one row)
  for (let i = 0; i < ids.length; i++) {
    let expContacts: FakeContact[] = [];
    const user = users[i];

    if (i > 0) {
      expContacts = [(m.get(user.id) || [])[1]];
    }
    expect(
      edges[i].length,
      `count for idx ${i} for id ${ids[0]} was not as expected`,
      // 1 row returned for everything but first one
    ).toBe(expContacts.length);

    // verify the edges are as expected
    // just the one (if result exxists)
    verifyUserToContactEdges(users[i], edges[i], expContacts);
  }
  verifyMultiCountQueryOffset(ids, m);

  ml.clear();

  // reload data
  const edges2 = await Promise.all(
    ids.map(async (id) => {
      const contacts = m.get(id) || [];
      const options = {
        clause: clause.Less("time", contacts[0].createdAt.toISOString()),
        limit: 1,
      };

      const loader = loaderFn(options);
      return loader.load(id);
    }),
  );

  // query again, same data
  // if context, we hit local cache. otherwise, hit db
  expect(edges).toStrictEqual(edges2);
  verifyMultiCountQueryOffset(ids, m, context);
}

function verifyGroupedData(
  ids: ID[],
  users: FakeUser[],
  edges: AssocEdge[][],
  m: Map<ID, FakeContact[]>,
  slice?: number,
) {
  for (let i = 0; i < ids.length; i++) {
    const user = users[i];
    let contacts = m.get(user.id) || [];
    if (slice) {
      contacts = contacts.slice(0, slice);
    }

    expect(
      edges[i].length,
      `count for idx ${i} for id ${ids[0]} was not as expected`,
    ).toBe(contacts.length);

    // verify the edges are as expected

    verifyUserToContactEdges(users[i], edges[i], contacts);
  }
}

function verifyGroupedCacheHit(ids: ID[]) {
  ml.verifyNoErrors();
  expect(ml.logs.length).toBe(ids.length);
  // cache hit for each id
  ml.logs.forEach((log, idx) => {
    expect(log).toStrictEqual({
      "dataloader-cache-hit": cacheDiagnosticKey(ids[idx]),
      tableName: "user_to_contacts_table",
    });
  });
}

function verifyDefaultContextCacheHit(ids: ID[]) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    const fields = [
      "id1",
      "id1_type",
      "edge_type",
      "id2",
      "id2_type",
      "time",
      "data",
      __hasGlobalSchema() ? "deleted_at" : "",
    ].filter((v) => v !== "");
    const cls = clause.AndOptional(
      clause.Eq("id1", ids[idx]),
      clause.Eq("edge_type", EdgeType.UserToContacts),
      __hasGlobalSchema() ? clause.Eq("deleted_at", null) : undefined,
    );
    const orderby: OrderBy = [
      {
        column: "time",
        direction: "DESC",
      },
    ];
    const cacheKey = getContextCacheKey({
      tableName: "user_to_contacts_table",
      fields,
      clause: cls,
      orderby,
      limit: getDefaultLimit(),
    });
    expect(log).toStrictEqual({
      "cache-hit": cacheDiagnosticKey(cacheKey),
      tableName: "user_to_contacts_table",
    });
  });
}

// manual fetch, fetch data for each id separately
function verifyMultiCountQueryCacheMiss(
  ids: ID[],
  slice?: number,
  disableTransformations?: boolean,
) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    const expQuery = buildQuery({
      tableName: "user_to_contacts_table",
      fields: [
        "id1",
        "id1_type",
        "edge_type",
        "id2",
        "id2_type",
        "time",
        "data",
        __hasGlobalSchema() ? "deleted_at" : "",
      ].filter((v) => v !== ""),
      clause: clause.AndOptional(
        clause.Eq("id1", ids[idx]),
        clause.Eq("edge_type", EdgeType.UserToContacts),
        __hasGlobalSchema() && !disableTransformations
          ? clause.Eq("deleted_at", null)
          : undefined,
      ),
      orderby: [
        {
          column: "time",
          direction: "DESC",
        },
      ],
      limit: slice || getDefaultLimit(),
    });
    expect(log).toStrictEqual({
      query: expQuery,
      values: [ids[idx], EdgeType.UserToContacts],
    });
  });
}

function verifyMultiCountQueryOffset(
  ids: ID[],
  m: Map<ID, FakeContact[]>,
  cachehit?: boolean,
) {
  expect(ml.logs.length).toBe(ids.length);
  ml.logs.forEach((log, idx) => {
    let contacts = m.get(ids[idx]) || [];
    const fields = [
      "id1",
      "id1_type",
      "edge_type",
      "id2",
      "id2_type",
      "time",
      "data",
      __hasGlobalSchema() ? "deleted_at" : "",
    ].filter((v) => v !== "");
    const cls = clause.AndOptional(
      clause.Eq("id1", ids[idx]),
      clause.Eq("edge_type", EdgeType.UserToContacts),
      clause.Less("time", contacts[0].createdAt.toISOString()),
      __hasGlobalSchema() ? clause.Eq("deleted_at", null) : undefined,
    );
    const orderby: OrderBy = [
      {
        column: "time",
        direction: "DESC",
      },
    ];
    if (cachehit) {
      // have queried before. we don't hit db again
      const cacheKey = getContextCacheKey({
        tableName: "user_to_contacts_table",
        fields,
        clause: cls,
        orderby,
        limit: 1,
      });
      expect(log).toStrictEqual({
        "cache-hit": cacheDiagnosticKey(cacheKey),
        tableName: "user_to_contacts_table",
      });

      return;
    }
    const expQuery = buildQuery({
      tableName: "user_to_contacts_table",
      fields: fields,
      clause: cls,
      orderby: orderby,
      limit: 1,
    });
    expect(log).toStrictEqual({
      query: expQuery,
      values: [
        ids[idx],
        EdgeType.UserToContacts,
        contacts[0].createdAt.toISOString(),
      ],
    });
  });
}
