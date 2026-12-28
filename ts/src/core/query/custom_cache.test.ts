import { TestContext } from "../../testutils/context/test_context";
import { setupSqlite } from "../../testutils/db/temp_db";
import { FakeContact, FakeUser } from "../../testutils/fake_data";
import {
  createAllContacts,
  createEdges,
  tempDBTables,
} from "../../testutils/fake_data/test_helpers";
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
