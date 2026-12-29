import { TestContext } from "../../testutils/context/test_context";
import { setupSqlite } from "../../testutils/db/temp_db";
import {
  FakeContact,
  FakeContactSchema,
  FakeUser,
} from "../../testutils/fake_data";
import {
  createAllContacts,
  createEdges,
  tempDBTables,
} from "../../testutils/fake_data/test_helpers";
import { SimpleAction } from "../../testutils/builder";
import { WriteOperation } from "../base";
import DB from "../db";
import {
  loadCustomData,
  loadCustomEnts,
  loadEntViaKey,
  loadEntXViaKey,
  loadRow,
} from "../ent";
import { CustomClauseQuery } from "./custom_clause_query";
import { Eq, TextIn } from "../clause";
import { QueryLoaderFactory, RawCountLoaderFactory } from "../loaders";
import { CustomEdgeQueryBase } from "./custom_query";

setupSqlite("sqlite:///custom_cache.db", tempDBTables);
beforeEach(async () => {
  await createEdges();
});

class Contacts extends CustomEdgeQueryBase<FakeUser, FakeContact> {
  async sourceEnt() {
    return null;
  }
}

test("a comma in one filter value cannot match two separate IDs", async () => {
  const ctx = new TestContext();
  const [user, [a, b]] = await createAllContacts({ ctx, slice: 2 });
  const read = async (ids: string[], name = "contacts") => {
    const query = new Contacts(user.viewer, {
      src: user,
      name,
      groupCol: "user_id",
      loadEntOptions: FakeContact.loaderOptions(),
      clause: TextIn("id", ids),
    });
    return [await query.queryRawCount(), (await query.queryEdges()).length];
  };
  const ids = [String(a.id), String(b.id)];
  expect(await read([ids.join(",")])).toEqual([0, 0]);
  expect(await read(ids)).toEqual([2, 2]);
  expect(await read(ids, "alsoContacts")).toEqual([2, 2]);
});

test("grouped loaders and reused query names isolate different base filters", async () => {
  const ctx = new TestContext();
  const [user, [contact]] = await createAllContacts({ ctx, slice: 1 });
  const read = async (id: string | number) => {
    const options = {
      tableName: "fake_contacts",
      groupCol: "user_id",
      clause: Eq("id", id),
    };
    const count = new RawCountLoaderFactory(options).createLoader(ctx);
    const data = new QueryLoaderFactory({
      ...options,
      fields: ["id"],
    }).createLoader(ctx);
    const query = new Contacts(user.viewer, {
      ...options,
      src: user,
      name: "contacts",
      loadEntOptions: FakeContact.loaderOptions(),
    });
    return [
      await count.load(user.id),
      (await data.load(user.id)).length,
      await query.queryRawCount(),
      (await query.queryEdges()).length,
    ];
  };
  expect(await read(contact.id)).toEqual([1, 1, 1, 1]);
  expect(await read(user.id)).toEqual([0, 0, 0, 0]);
});

test("custom counts batch different sources and reuse zero counts", async () => {
  const ctx = new TestContext();
  const [first] = await createAllContacts({ ctx, slice: 1 });
  const [second] = await createAllContacts({ ctx, slice: 2 });
  const count = (user: FakeUser) =>
    new Contacts(first.viewer, {
      src: user,
      name: "contacts",
      groupCol: "user_id",
      loadEntOptions: FakeContact.loaderOptions(),
      clause: Eq("user_id", first.id),
    }).queryRawCount();
  const pool = DB.getInstance().getPool();
  const grouped = jest.spyOn(pool, "queryAll");
  const single = jest.spyOn(pool, "query");
  try {
    expect(
      await Promise.all([count(first), count(first), count(second)]),
    ).toEqual([1, 1, 0]);
    expect(await count(second)).toBe(0);
    expect(grouped).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
  } finally {
    grouped.mockRestore();
    single.mockRestore();
  }
});

test.each([
  "page",
  "group",
  "clause",
  "data",
  "ents",
  "unique",
  "uniqueX",
])("an overlapping delete prevents late %s reads from priming fresh loaders", async (source) => {
  const ctx = new TestContext();
  const [user, contacts] = await createAllContacts({ ctx, slice: 2 });
  const viewer = user.viewer;
  const opts = { ...FakeContact.loaderOptions(), prime: true };
  const query = () =>
    new Contacts(viewer, {
      src: user,
      name: "contacts",
      groupCol: "user_id",
      loadEntOptions: opts,
    });
  const first = query().first(1);
  const page = await first.queryPageInfo();
  const [firstID] = await first.queryIDs();
  const contact = contacts.find((c) => c.id !== firstID)!;
  const filter = { clause: Eq("id", contact.id) };
  const read = () => {
    switch (source) {
      case "page":
        return query().first(1, page.endCursor).queryEnts();
      case "group":
        return query().queryEnts();
      case "clause":
        return new CustomClauseQuery(viewer, {
          ...filter,
          name: "contact",
          loadEntOptions: opts,
        }).queryEnts();
      case "data":
        return loadCustomData(opts, filter, ctx);
      case "unique":
      case "uniqueX": {
        const load = source === "unique" ? loadEntViaKey : loadEntXViaKey;
        return load(viewer, contact.id, opts).then((ent) => (ent ? [ent] : []));
      }
      default:
        return loadCustomEnts(viewer, opts, filter);
    }
  };
  ctx.cache.reset();
  const pool = DB.getInstance().getPool();
  const queryAll = pool.queryAll.bind(pool);
  // Invalidate after SQLite has read the row, before Ent sees the result.
  const delayed = jest
    .spyOn(pool, "queryAll")
    .mockImplementationOnce(async (...args) => {
      const result = await queryAll(...args);
      await new SimpleAction(
        viewer,
        FakeContactSchema,
        new Map(),
        WriteOperation.Delete,
        contact,
      ).save();
      return result;
    });
  try {
    expect((await read()).map((r) => r.id)).toContain(contact.id);
    expect(await FakeContact.loadRawData(contact.id, ctx)).toBeNull();
    expect(await FakeContact.load(viewer, contact.id)).toBeNull();
  } finally {
    delayed.mockRestore();
  }
});

test("a numeric miss and a matching text value have independent row cache entries", async () => {
  const ctx = new TestContext();
  const db = DB.getInstance().getSQLiteClient();
  db.execSync("CREATE TABLE text_keys (id TEXT PRIMARY KEY)");
  db.execSync("INSERT INTO text_keys VALUES ('1')");
  const get = (id: number | string) =>
    loadRow({
      tableName: "text_keys",
      fields: ["id"],
      clause: Eq("id", id),
      context: ctx,
    });
  expect([await get(1), await get("1")]).toEqual([null, { id: "1" }]);
  ctx.cache.reset();
  expect([await get("1"), await get(1)]).toEqual([{ id: "1" }, null]);
  ctx.cache.reset();
  expect(await Promise.all([get(1), get("1")])).toEqual([null, { id: "1" }]);
});
