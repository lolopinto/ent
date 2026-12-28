import {
  FakeContact,
  FakeUser,
  UserToContactsFkeyQuery,
  UserToContactsFkeyQueryAsc,
} from "../../testutils/fake_data/index";
import { MockLogs } from "../../testutils/mock_log";
import { Viewer } from "../base";
import { Eq } from "../clause";
import { commonTests } from "./shared_test";
import { TestContext } from "../../testutils/context/test_context";
import { TempDB } from "../../testutils/db/temp_db";
import {
  createPostgresFilterContacts,
  setupTempDB,
} from "../../testutils/fake_data/test_helpers";
import { CustomEdgeQueryBase } from "./custom_query";

const ml = new MockLogs();
ml.mock();

describe("custom query", () => {
  commonTests({
    newQuery(viewer: Viewer, user: FakeUser) {
      return UserToContactsFkeyQuery.query(viewer, user);
    },
    ml,
    uniqKey: "fake_contacts",
    tableName: "fake_contacts",
    clause: Eq("user_id", ""),
    orderby: [
      {
        column: "created_at",
        direction: "DESC",
      },
      {
        column: "id",
        direction: "DESC",
      },
    ],
    livePostgresDB: true,
  });
});

describe("custom query ASC", () => {
  commonTests({
    newQuery(viewer: Viewer, user: FakeUser) {
      return UserToContactsFkeyQueryAsc.query(viewer, user);
    },
    ml,
    uniqKey: "fake_contacts_asc",
    tableName: "fake_contacts",
    clause: Eq("user_id", ""),
    orderby: [
      {
        column: "created_at",
        direction: "ASC",
      },
      {
        column: "id",
        direction: "ASC",
      },
    ],
    livePostgresDB: true,
  });
});

describe("filtered custom counts on Postgres", () => {
  class Contacts extends CustomEdgeQueryBase<FakeUser, FakeContact> {
    async sourceEnt() {
      return null;
    }
  }

  let tdb: TempDB;
  beforeAll(async () => {
    tdb = await setupTempDB();
  });
  afterAll(() => tdb.afterAll());

  for (const filter of ["jsonPath", "array"] as const) {
    test(`isolates ${filter} filters in either order across query names`, async () => {
      const ctx = new TestContext();
      const [a, b] = await createPostgresFilterContacts(ctx, "contacts");
      const count = (source: typeof a, name: string, predicate = source[filter]) =>
        new Contacts(source.user.viewer, {
          src: source.user,
          name,
          groupCol: "user_id",
          loadEntOptions: FakeContact.loaderOptions(),
          clause: predicate,
        }).queryRawCount();

      for (const [first, second] of [[a, b], [b, a]]) {
        for (const concurrent of [false, true]) {
          ctx.cache.reset();
          const one = count(first, "contacts");
          const counts = concurrent
            ? await Promise.all([one, count(second, "otherContacts")])
            : [await one, await count(second, "otherContacts")];
          expect(counts).toEqual([1, 1]);
          expect(await count(first, "contacts", second[filter])).toBe(0);
          expect(await count(second, "otherContacts", first[filter])).toBe(0);
        }
      }
    });
  }
});
