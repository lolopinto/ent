import { TestContext } from "../../testutils/context/test_context";
import { setupSqlite } from "../../testutils/db/temp_db";
import { FakeContact, FakeUser } from "../../testutils/fake_data";
import {
  createAllContacts,
  createEdges,
  tempDBTables,
} from "../../testutils/fake_data/test_helpers";
import DB from "../db";
import { Eq } from "../clause";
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
