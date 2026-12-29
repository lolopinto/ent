import { cacheDiagnosticKey } from "./cache_utils";
import {
  PrivacyPolicy,
  ID,
  Ent,
  Data,
  Viewer,
  Context,
  SelectDataOptions,
  LoadEntOptions,
  LoadRowOptions,
  EditRowOptions,
  Allow,
  Deny,
} from "./base";
import { LoggedOutViewer, IDViewer } from "./viewer";
import {
  AlwaysDenyRule,
  AllowIfViewerRule,
  AlwaysDenyPrivacyPolicy,
  AlwaysAllowPrivacyPolicy,
  AllowIfViewerPrivacyPolicy,
  AllowIfViewerHasIdentityPrivacyPolicy,
} from "./privacy";
import { buildInsertQuery, buildUpdateQuery } from "./ent";
import { queryOptions } from "../testutils/db_mock";
import { createRowForTest, editRowForTest } from "../testutils/write";
import * as ent from "./ent";
import { ContextCache } from "./context";
import * as clause from "./clause";
import DB from "./db";
import each from "jest-each";
import { ObjectLoaderFactory } from "./loaders";
import { buildQuery } from "./query_impl";

import {
  integer,
  table,
  text,
  setupSqlite,
  setupPostgres,
} from "../testutils/db/temp_db";
import { MockLogs } from "../testutils/mock_log";
import { clearLogLevels, setLogLevels } from "./logger";
import { BaseEnt } from "../testutils/builder";

const loggedOutViewer = new LoggedOutViewer();

const selectOptions: SelectDataOptions = {
  tableName: "users",
  fields: ["bar", "baz", "foo"],
  key: "bar",
};
const selectOptionsContacts: SelectDataOptions = {
  tableName: "contacts",
  fields: ["bar", "baz", "foo"],
  key: "bar",
};
const selectOptionsEvenContactsVisible: SelectDataOptions = {
  tableName: "accounts",
  fields: ["bar", "baz", "foo"],
  key: "bar",
};
const loaderFactory = new ObjectLoaderFactory(selectOptions);
const loaderFactoryContacts = new ObjectLoaderFactory(selectOptionsContacts);
const loaderFactoryEvenContactsVisible = new ObjectLoaderFactory(
  selectOptionsEvenContactsVisible,
);

class User extends BaseEnt {
  baz: string | null;
  foo: string | null;
  accountID: string;
  nodeType = "User";
  getPrivacyPolicy(): PrivacyPolicy<this> {
    return {
      rules: [AllowIfViewerRule, AlwaysDenyRule],
    };
  }
  constructor(
    public viewer: Viewer,
    public data: Data,
  ) {
    super(viewer, data);
    this.baz = data["baz"];
    this.foo = data["foo"];
  }

  getKey(): string {
    return "bar";
  }

  static async load(v: Viewer, id: ID): Promise<User | null> {
    return ent.loadEnt(v, id, User.loaderOptions());
  }

  static async loadX(v: Viewer, id: ID): Promise<User> {
    return ent.loadEntX(v, id, User.loaderOptions());
  }

  static loaderOptions(): LoadEntOptions<User> {
    return {
      ...selectOptions,
      ent: this,
      loaderFactory,
    };
  }
}

// Contact has field privacy
class Contact extends BaseEnt {
  baz: string | null;
  foo: string | null;
  accountID: string;
  nodeType = "Contact";

  getPrivacyPolicy(): PrivacyPolicy<this> {
    return AllowIfViewerPrivacyPolicy;
  }

  constructor(
    public viewer: Viewer,
    public data: Data,
  ) {
    super(viewer, data);
    this.baz = data["baz"];
    this.foo = data["foo"];
  }

  getKey(): string {
    return "bar";
  }

  static async load(v: Viewer, id: ID): Promise<Contact | null> {
    return ent.loadEnt(v, id, Contact.loaderOptions());
  }

  static async loadX(v: Viewer, id: ID): Promise<Contact> {
    return ent.loadEntX(v, id, Contact.loaderOptions());
  }

  static loaderOptions(): LoadEntOptions<Contact> {
    return {
      ...selectOptions,
      tableName: "contacts",
      ent: this,
      loaderFactory: loaderFactoryContacts,
      fieldPrivacy: new Map<string, PrivacyPolicy>([
        // foo never visible
        ["foo", AlwaysDenyPrivacyPolicy],
        // baz always visible
        ["baz", AlwaysAllowPrivacyPolicy],
      ]),
    };
  }
}

class Account extends Contact {
  baz: string | null;
  foo: string | null;
  accountID: string;
  nodeType = "Account";

  getPrivacyPolicy(): PrivacyPolicy<this> {
    return AllowIfViewerHasIdentityPrivacyPolicy;
  }

  static async load(v: Viewer, id: ID): Promise<Account | null> {
    return ent.loadEnt(v, id, Account.loaderOptions());
  }

  static async loadX(v: Viewer, id: ID): Promise<Account> {
    return ent.loadEntX(v, id, Account.loaderOptions());
  }

  static loaderOptions(): LoadEntOptions<Account> {
    return {
      ...selectOptions,
      tableName: "accounts",
      ent: this,
      loaderFactory: loaderFactoryEvenContactsVisible,
      fieldPrivacy: new Map<string, PrivacyPolicy>([
        // foo visible if id is divisible by 3
        [
          "foo",
          {
            rules: [
              {
                async apply(v: Viewer, ent?: Ent) {
                  return typeof v.viewerID === "number" && v.viewerID % 3 === 0
                    ? Allow()
                    : Deny();
                },
              },
              AlwaysDenyRule,
            ],
          },
        ],
        // baz visible if id is even
        [
          "baz",
          {
            rules: [
              {
                async apply(v: Viewer, ent?: Ent) {
                  return typeof v.viewerID === "number" && v.viewerID % 2 === 0
                    ? Allow()
                    : Deny();
                },
              },
              AlwaysDenyRule,
            ],
          },
        ],
      ]),
    };
  }
}

let ctx: Context;
const ml = new MockLogs();

beforeAll(() => {
  ml.mock();
});

afterAll(() => {
  ml.restore();
});

beforeEach(() => {
  ctx = getCtx();
  setLogLevels(["query", "error", "cache"]);
  ml.clear();
});

afterEach(() => {
  clearLogLevels();
});

interface TestCtx extends Context {
  setViewer(v: Viewer);
}
function getCtx(v?: Viewer): TestCtx {
  let viewer = v || loggedOutViewer;
  let ctx = {
    getViewer: () => {
      return viewer;
    },
    setViewer: (v: Viewer) => {
      viewer = v;
    },
    cache: new ContextCache(),
  };
  return ctx;
}

function getIDViewer(id: ID, ctx?: TestCtx) {
  if (!ctx) {
    ctx = getCtx();
  }
  let v = new IDViewer(id, { context: ctx });
  ctx.setViewer(v);
  return v;
}

interface loadRowFn {
  (options: LoadRowOptions): Promise<Data | null>;
}

interface getQueriesFn {
  (options: LoadRowOptions): [Data[], Data[]];
}

function validateQueries(expQueries: Data[]) {
  if (ml.logs.length !== expQueries.length) {
    console.debug(ml.logs, expQueries);
  }
  expect(ml.logs.length).toBe(expQueries.length);
  expect(ml.logs).toMatchObject(expQueries);
}

async function createRows(fields: Data[], tableName: string): Promise<void> {
  ml.clear();
  let insertStatements: queryOptions[] = [];

  // manually doing this in specified order to ensure tests are deterministic
  for (const data of fields) {
    const [query, values] = buildInsertQuery({
      fields: data,
      tableName: tableName,
      fieldsToLog: data,
    });
    insertStatements.push({ query, values });
    await createRowForTest({
      fields: data,
      tableName: tableName,
      fieldsToLog: data,
    });
  }

  validateQueries(insertStatements);
  ml.clear();
}

async function createDefaultRow() {
  await createRows(
    [
      {
        bar: 1,
        baz: "baz",
        foo: "foo",
      },
    ],
    selectOptions.tableName,
  );
}

async function loadTestRow(
  fn: loadRowFn,
  getExpQueries: getQueriesFn,
  addCtx?: boolean,
  disableWrite?: boolean,
) {
  ml.clear();

  if (!disableWrite) {
    await createDefaultRow();
  }

  let options: LoadRowOptions = {
    ...selectOptions,
    clause: clause.Eq("bar", 1),
  };
  if (addCtx) {
    options.context = ctx!;
  }
  const [expQueries1, expQueries2] = getExpQueries(options);

  const row = await fn(options);
  validateQueries(expQueries1);

  const row2 = await fn(options);
  validateQueries(expQueries2);

  if (addCtx) {
    // exact same row when there's context
    expect(row).toBe(row2);
  } else {
    expect(row).toStrictEqual(row2);
  }
}

interface loadRowsFn {
  (options: LoadRowOptions): Promise<Data | null>;
}

async function loadTestRows(
  fn: loadRowsFn,
  getExpQueries: getQueriesFn,
  addCtx?: boolean,
) {
  ml.clear();

  const fields: Data[] = [1, 2, 3].map((id) => {
    return {
      bar: id,
      baz: "baz",
      foo: "foo",
    };
  });
  await createRows(fields, selectOptions.tableName);

  let options: LoadRowOptions = {
    ...selectOptions,
    clause: clause.IntegerIn("bar", [1, 2, 3]),
  };
  if (addCtx) {
    options.context = ctx!;
  }

  const [expQueries1, expQueries2] = getExpQueries(options);

  const rows = await fn(options);
  expect(ml.logs.length).toEqual(expQueries1.length);
  expect(ml.logs).toStrictEqual(expQueries1);

  const rows2 = await fn(options);
  expect(ml.logs.length).toEqual(expQueries2.length);
  expect(ml.logs).toStrictEqual(expQueries2);

  if (addCtx) {
    expect(rows).toBe(rows2);
  } else {
    expect(rows).toStrictEqual(rows2);
  }
}

interface loadEntFn {
  (): Promise<User | null>;
}

interface getEntQueriesFn {
  (): [Data[], Data[]];
}

async function loadTestEnt(
  fn: loadEntFn,
  getExpQueries: getEntQueriesFn,
  addCtx?: boolean,
  disableWrite?: boolean,
  throwsErr?: boolean,
): Promise<[User | null, User | null]> {
  if (!disableWrite) {
    await createDefaultRow();
  }

  const [expQueries1, expQueries2] = getExpQueries();

  let ent1: User | null = null;
  let ent2: User | null = null;
  if (throwsErr) {
    try {
      ent1 = await fn();
      throw Error(`should have thrown`);
    } catch (err) {}
  } else {
    ent1 = await fn();
  }
  expect(ml.logs.length).toBe(expQueries1.length);
  expect(ml.logs).toStrictEqual(expQueries1);

  if (throwsErr) {
    try {
      ent2 = await fn();
      throw Error(`should have thrown`);
    } catch (err) {}
  } else {
    ent2 = await fn();
  }
  expect(ml.logs.length).toBe(expQueries2.length);
  expect(ml.logs).toStrictEqual(expQueries2);

  const row = ent1?.data;
  const row2 = ent2?.data;

  if (addCtx) {
    // exact same row when there's context
    expect(row).toBe(row2);
  } else {
    expect(row).toStrictEqual(row2);
  }

  return [ent1, ent2];
}

async function testLoadRow(addCtx?: boolean, disableWrite?: boolean) {
  await loadTestRow(
    ent.loadRow,
    (options) => {
      const queryOption = {
        query: buildQuery(options),
        values: options.clause.values(),
      };

      // when there's a context cache, we only run the query once so should be the same result
      if (addCtx) {
        return [
          [queryOption],
          [
            queryOption,
            // cache hit on 2nd query
            {
              "cache-hit": cacheDiagnosticKey(
                "fields:bar,baz,foo,clause:bar=1",
              ),
              tableName: options.tableName,
            },
          ],
        ];
      }
      // not cached (no context), so multiple queries made here
      return [[queryOption], [queryOption, queryOption]];
    },
    addCtx,
    disableWrite,
  );
}

describe("field privacy snapshots", () => {
  class RawContact extends Contact {
    rawData?: Data;
    __setRawDBData(data: Data) {
      this.rawData = data;
    }
  }

  test("allowed fields use one snapshot and keep the original entity", async () => {
    const ownKeys = jest.fn(Reflect.ownKeys);
    const row = new Proxy<Data>(
      { bar: 1, foo: "visible", baz: null },
      { ownKeys },
    );
    const contact = await ent.applyPrivacyPolicyForRow(
      new IDViewer(1),
      {
        ...Contact.loaderOptions(),
        ent: RawContact,
        fieldPrivacy: new Map([
          ["foo", AlwaysAllowPrivacyPolicy],
          ["baz", AlwaysDenyPrivacyPolicy],
          ["missing", AlwaysDenyPrivacyPolicy],
        ]),
      },
      row,
    );
    expect(ownKeys).toHaveBeenCalledTimes(1);
    expect(contact?.data).toBe(row);
    expect(contact?.rawData).not.toBe(row);
    row.foo = "later";
    expect(contact?.rawData?.foo).toBe("visible");
  });

  test("concurrent denials redact one copy of the pre-policy snapshot", async () => {
    const row = { bar: 1, foo: "one", baz: "two", label: "before" };
    const deny: PrivacyPolicy = {
      rules: [
        {
          async apply() {
            await Promise.resolve();
            row.label = "later";
            return Deny();
          },
        },
      ],
    };
    const contact = await ent.applyPrivacyPolicyForRow(
      new IDViewer(1),
      {
        ...Contact.loaderOptions(),
        ent: RawContact,
        fieldPrivacy: new Map([
          ["foo", deny],
          ["baz", deny],
        ]),
      },
      row,
    );
    expect(contact?.data).toMatchObject({
      foo: null,
      baz: null,
      label: "before",
    });
    expect(contact?.rawData).toMatchObject({
      foo: "one",
      baz: "two",
      label: "before",
    });
    expect(row).toMatchObject({ foo: "one", baz: "two", label: "later" });
  });
});

function commonTests() {
  describe("loadRow", () => {
    test("with context", async () => {
      await testLoadRow(true);
    });

    test("without context", async () => {
      await testLoadRow(false);
    });
  });

  describe("loadRows", () => {
    test("with context", async () => {
      await loadTestRows(
        ent.loadRows,
        (options) => {
          const qOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };

          // when there's a context cache, we only run the query once
          return [
            [qOption],
            [
              qOption,
              {
                // cache hit on 2nd query
                "cache-hit": cacheDiagnosticKey(
                  "fields:bar,baz,foo,clause:in:bar:[1,2,3]",
                ),
                tableName: options.tableName,
              },
            ],
          ];
        },
        true,
      );
    });

    test("without context", async () => {
      await loadTestRows(ent.loadRows, (options) => {
        const queryOption = {
          query: buildQuery(options),
          values: options.clause.values(),
        };

        // not cached, so multiple queries made here
        return [[queryOption], [queryOption, queryOption]];
      });
    });
  });

  describe("loadEnt", () => {
    // TODO this is all confusing
    test("with context", async () => {
      // write it once before all the checks since
      // repeated calls to loadTestEnt
      await createDefaultRow();

      let ctx = getCtx();
      const vc = new LoggedOutViewer(ctx);
      ctx.setViewer(vc);

      const options = {
        ...User.loaderOptions(),
        // gonna end up being a data loader...
        clause: clause.IntegerIn("bar", [1]),
      };

      const testEnt = async (vc: Viewer) => {
        return loadTestEnt(
          () => ent.loadEnt(vc, 1, User.loaderOptions()),
          () => {
            const queryOption = {
              query: buildQuery(options),
              values: options.clause.values(),
            };
            // when there's a context cache, we only run the query once so should be the same result
            const expQueries1: Data[] = [queryOption];
            const cacheHit: Data = {
              "dataloader-cache-hit": cacheDiagnosticKey(1),
              tableName: options.tableName,
            };
            const entLoggedoutCacheHit: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(new LoggedOutViewer(), 1, User.loaderOptions()),
              ),
            };
            const entCacheHit: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(vc, 1, User.loaderOptions()),
              ),
            };
            // query first time, 2nd time ent cache
            const expQueries2: Data[] = [queryOption, entLoggedoutCacheHit];

            // 2nd time. with different viewer. more hits
            if (vc instanceof IDViewer) {
              // ent logged out cache hit of second one, then ent cache hit
              expQueries1.push(entLoggedoutCacheHit, cacheHit);
              // first time hit cacheHit, second time ent cache
              expQueries2.push(cacheHit, entCacheHit);
            }
            return [expQueries1, expQueries2];
          },
          true,
          true,
        );
      };

      const [ent1, ent2] = await testEnt(vc);

      // same context, change viewer
      const vc2 = getIDViewer(1, ctx);

      // we still reuse the same raw-data query since it's viewer agnostic
      // context cache works as viewer is changed
      const [ent3, ent4] = await testEnt(vc2);

      // no viewer, nothing loaded
      expect(ent1).toBe(null);
      expect(ent2).toBe(null);

      // viewer, same data reused and privacy respected
      expect(ent3).not.toBe(null);
      expect(ent3?.id).toBe(1);
      expect(ent3?.baz).toBe("baz");
      expect(ent3?.foo).toBe("foo");
      expect(ent3?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: "foo",
      });

      expect(ent4).not.toBe(null);
      expect(ent4?.id).toBe(1);
      expect(ent4?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: "foo",
      });
      expect(ent4?.baz).toBe("baz");
      expect(ent4?.foo).toBe("foo");
    });

    test("without context", async () => {
      const vc = new LoggedOutViewer();

      const options = {
        ...User.loaderOptions(),
        // no dataloader. simple query
        clause: clause.Eq("bar", 1),
      };

      await loadTestEnt(
        () => ent.loadEnt(vc, 1, User.loaderOptions()),
        () => {
          const queryOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // when there's a context cache, we only run the query once so should be the same result
          return [[queryOption], [queryOption, queryOption]];
        },
        false,
      );
    });
  });

  describe("loadEnt with field privacy", () => {
    test("with context", async () => {
      // write it once before all the checks since
      // repeated calls to loadTestEnt
      await createRows(
        [
          {
            bar: 1,
            baz: "baz",
            foo: "foo",
          },
        ],
        "contacts",
      );

      let ctx = getCtx();
      const vc = new LoggedOutViewer(ctx);
      ctx.setViewer(vc);

      const options = {
        ...Contact.loaderOptions(),
        // gonna end up being a data loader...
        clause: clause.IntegerIn("bar", [1]),
      };

      const testEnt = async (vc: Viewer) => {
        return loadTestEnt(
          () => ent.loadEnt(vc, 1, Contact.loaderOptions()),
          () => {
            const queryOption = {
              query: buildQuery(options),
              values: options.clause.values(),
            };
            // when there's a context cache, we only run the query once so should be the same result
            const expQueries1: Data[] = [queryOption];
            const cacheHit: Data = {
              "dataloader-cache-hit": cacheDiagnosticKey(1),
              tableName: options.tableName,
            };
            const entLoggedoutCacheHit: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(
                  new LoggedOutViewer(),
                  1,
                  Contact.loaderOptions(),
                ),
              ),
            };
            const entCacheHit: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(vc, 1, Contact.loaderOptions()),
              ),
            };
            const expQueries2: Data[] = [queryOption, entLoggedoutCacheHit];

            // 2nd time. with different viewer. more hits
            if (vc instanceof IDViewer) {
              // id get cacheHit after
              expQueries1.push(entLoggedoutCacheHit, cacheHit);
              expQueries2.push(cacheHit, entCacheHit);
            }
            return [expQueries1, expQueries2];
          },
          true,
          true,
        );
      };

      const [ent1, ent2] = await testEnt(vc);

      // same context, change viewer
      const vc2 = getIDViewer(1, ctx);

      // we still reuse the same raw-data query since it's viewer agnostic
      // context cache works as viewer is changed
      const [ent3, ent4] = await testEnt(vc2);

      // no viewer, nothing loaded
      expect(ent1).toBe(null);
      expect(ent2).toBe(null);

      expect(ent3).not.toBe(null);
      expect(ent3?.id).toBe(1);
      expect(ent3?.baz).toBe("baz");
      expect(ent3?.foo).toBeNull();
      expect(ent3?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });

      expect(ent4).not.toBe(null);
      expect(ent4?.id).toBe(1);
      expect(ent4?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });
      expect(ent4?.baz).toBe("baz");
      expect(ent4?.foo).toBeNull();
    });

    test("with context. ent visible. field with different policies", async () => {
      // write it once before all the checks since
      // repeated calls to loadTestEnt
      await createRows(
        [
          {
            bar: 1,
            baz: "baz",
            foo: "foo",
          },
        ],
        "accounts",
      );

      let ctx = getCtx();
      const vc = getIDViewer(1, ctx);
      ctx.setViewer(vc);

      const options = {
        ...Account.loaderOptions(),
        // gonna end up being a data loader...
        clause: clause.IntegerIn("bar", [1]),
      };

      const testEnt = async (vc: Viewer) => {
        return loadTestEnt(
          () => ent.loadEnt(vc, 1, Account.loaderOptions()),
          () => {
            const queryOption = {
              query: buildQuery(options),
              values: options.clause.values(),
            };
            // when there's a context cache, we only run the query once so should be the same result
            const expQueries1: Data[] = [queryOption];
            const cacheHit: Data = {
              "dataloader-cache-hit": cacheDiagnosticKey(1),
              tableName: options.tableName,
            };
            const entCacheHit1: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(getIDViewer(1, ctx), 1, Account.loaderOptions()),
              ),
            };
            const entCacheHit2: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(getIDViewer(2, ctx), 1, Account.loaderOptions()),
              ),
            };
            const entCacheHit3: Data = {
              "ent-cache-hit": cacheDiagnosticKey(
                ent.getEntKey(getIDViewer(3, ctx), 1, Account.loaderOptions()),
              ),
            };
            const expQueries2: Data[] = [queryOption, entCacheHit1];

            // 2nd time. with different viewer. more hits
            if (vc.viewerID === 2 || vc.viewerID === 3) {
              expQueries1.push(entCacheHit1, cacheHit);
              expQueries2.push(cacheHit, entCacheHit2);
            }
            // 3rd time. with different viewer. more hits
            if (vc.viewerID === 3) {
              expQueries1.push(entCacheHit2, cacheHit);
              expQueries2.push(cacheHit, entCacheHit3);
            }
            return [expQueries1, expQueries2];
          },
          true,
          true,
        );
      };

      const [ent1, ent2] = await testEnt(vc);

      // same context, change viewer
      const vc2 = getIDViewer(2, ctx);

      // we still reuse the same raw-data query since it's viewer agnostic
      // context cache works as viewer is changed
      const [ent3, ent4] = await testEnt(vc2);

      // same context, change viewer
      const vc3 = getIDViewer(3, ctx);

      // we still reuse the same raw-data query since it's viewer agnostic
      // context cache works as viewer is changed
      const [ent5, ent6] = await testEnt(vc3);

      expect(ent1).not.toBe(null);
      expect(ent1?.id).toBe(1);
      expect(ent1?.baz).toBe(null);
      expect(ent1?.foo).toBeNull();
      expect(ent1?.data).toEqual({
        bar: 1,
        baz: null,
        foo: null,
      });
      expect(ent1?.baz).toBe(null);

      expect(ent2).not.toBe(null);
      expect(ent2?.id).toBe(1);
      expect(ent2?.baz).toBe(null);
      expect(ent2?.foo).toBeNull();
      expect(ent2?.data).toEqual({
        bar: 1,
        baz: null,
        foo: null,
      });

      // baz visible...
      expect(ent3).not.toBe(null);
      expect(ent3?.id).toBe(1);
      expect(ent3?.baz).toBe("baz");
      expect(ent3?.foo).toBeNull();
      expect(ent3?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });

      expect(ent4).not.toBe(null);
      expect(ent4?.id).toBe(1);
      expect(ent4?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });
      expect(ent4?.baz).toBe("baz");
      expect(ent4?.foo).toBeNull();

      // baz not visible...foo visible
      expect(ent5).not.toBe(null);
      expect(ent5?.id).toBe(1);
      expect(ent5?.baz).toBeNull();
      expect(ent5?.foo).toBe("foo");
      expect(ent5?.data).toEqual({
        bar: 1,
        baz: null,
        foo: "foo",
      });

      expect(ent6).not.toBe(null);
      expect(ent6?.id).toBe(1);
      expect(ent6?.data).toEqual({
        bar: 1,
        baz: null,
        foo: "foo",
      });
      expect(ent6?.baz).toBeNull();
      expect(ent6?.foo).toBe("foo");
    });
  });

  describe("loadEnt parallel queries", () => {
    // write it once before all the tests since
    // repeated calls to loadTestEnt

    beforeEach(async () => {
      const fields = [1, 2, 3].map((id) => {
        return {
          bar: id,
          baz: "baz",
          foo: "foo",
        };
      });
      await createRows(fields, selectOptions.tableName);
    });

    test("parallel queries with context", async () => {
      const vc = getIDViewer(1);

      // 3 loadEnts at the same time
      const [ent1, ent2, ent3] = await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      // only 1 ent visible
      expect(ent1).not.toBe(null);
      expect(ent2).toBe(null);
      expect(ent3).toBe(null);

      const options = {
        ...User.loaderOptions(),
        // gets coalesced into 1 IN clause...
        clause: clause.IntegerIn("bar", [1, 2, 3]),
      };
      const expQueries = [
        {
          query: buildQuery(options),
          values: options.clause.values(),
        },
      ];

      validateQueries(expQueries);

      // load the data again
      // everything should still be in cache
      const [ent4, ent5, ent6] = await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      // only 1 ent visible (same as before)
      expect(ent4).not.toBe(null);
      expect(ent5).toBe(null);
      expect(ent6).toBe(null);

      // cache hit now
      const expQueries2 = [
        ...expQueries,
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 1, User.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 2, User.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 3, User.loaderOptions()),
          ),
        },
      ];
      validateQueries(expQueries2);

      // exact same row.
      expect(ent1?.data).toBe(ent4?.data);
    });

    test("parallel queries without context", async () => {
      const vc = new IDViewer(1);

      // 3 loadEnts at the same time
      const [ent1, ent2, ent3] = await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      // only 1 ent visible
      expect(ent1).not.toBe(null);
      expect(ent2).toBe(null);
      expect(ent3).toBe(null);

      // a different query sent for each id so ending up with 3
      let expQueries: queryOptions[] = [1, 2, 3].map((id) => {
        const options = {
          ...User.loaderOptions(),
          clause: clause.Eq("bar", id),
        };
        return {
          query: buildQuery(options),
          values: options.clause.values(),
        };
      });

      validateQueries(expQueries);

      // load the data again
      const [ent4, ent5, ent6] = await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      // only 1 ent visible (same as before)
      expect(ent4).not.toBe(null);
      expect(ent5).toBe(null);
      expect(ent6).toBe(null);

      validateQueries([...expQueries, ...expQueries]);
    });
  });

  describe("loadEntX", () => {
    test("with context", async () => {
      const vc = getIDViewer(1);

      const options = {
        ...User.loaderOptions(),
        // context. dataloader. in query
        clause: clause.IntegerIn("bar", [1]),
      };

      const testEnt = async (vc: Viewer) => {
        return loadTestEnt(
          () => ent.loadEntX(vc, 1, User.loaderOptions()),
          () => {
            const qOption = {
              query: buildQuery(options),
              values: options.clause.values(),
            };
            // when there's a context cache, we only run the query once
            // 2nd time there's a dataloader cache hit
            return [
              [qOption],
              [
                qOption,
                {
                  "ent-cache-hit": cacheDiagnosticKey(
                    ent.getEntKey(vc, 1, User.loaderOptions()),
                  ),
                },
              ],
            ];
          },
          true,
        );
      };

      const [ent1, ent2] = await testEnt(vc);

      expect(ent1).not.toBe(null);
      expect(ent2).not.toBe(null);

      expect(ent1?.id).toBe(1);
      expect(ent2?.id).toBe(1);
    });

    test("with context error", async () => {
      const vc = getIDViewer(2);

      const options = {
        ...User.loaderOptions(),
        // context. dataloader. in query
        clause: clause.IntegerIn("bar", [1]),
      };

      const testEnt = async (vc: Viewer) => {
        return loadTestEnt(
          () => ent.loadEntX(vc, 1, User.loaderOptions()),
          () => {
            const qOption = {
              query: buildQuery(options),
              values: options.clause.values(),
            };
            // when there's a context cache, we only run the query once
            // 2nd time there's a ent cache hit
            return [
              [qOption],
              [
                qOption,
                {
                  "ent-cache-hit": cacheDiagnosticKey(
                    ent.getEntKey(vc, 1, User.loaderOptions()),
                  ),
                },
              ],
            ];
          },
          true,
          false,
          true,
        );
      };

      const [ent1, ent2] = await testEnt(vc);

      // it threw internally and has been handled supposedly
      expect(ent1).toBe(null);
      expect(ent2).toBe(null);
    });

    test("without context", async () => {
      const vc = new IDViewer(1);

      const options = {
        ...User.loaderOptions(),
        // no context, simple query
        clause: clause.Eq("bar", 1),
      };

      await loadTestEnt(
        () => ent.loadEntX(vc, 1, User.loaderOptions()),
        () => {
          const queryOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // when there's a context cache, we only run the query once so should be the same result
          return [[queryOption], [queryOption, queryOption]];
        },
      );
    });
  });

  describe("loadEnt(X)FromClause", () => {
    let cls = clause.And(clause.Eq("bar", 1), clause.Eq("baz", "baz"));

    const options = {
      ...User.loaderOptions(),
      clause: cls,
    };

    test("with context", async () => {
      const vc = getIDViewer(1);

      await loadTestEnt(
        () => ent.loadEntFromClause(vc, User.loaderOptions(), cls),
        () => {
          const qOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // when there's a context cache, we only run the query once so should be the same result
          return [
            [qOption],
            [
              qOption,
              {
                "cache-hit": cacheDiagnosticKey(
                  'fields:bar,baz,foo,clause:bar=1 AND baz="baz"',
                ),
                tableName: options.tableName,
              },
            ],
          ];
        },
        true,
      );
    });

    test("without context", async () => {
      const vc = new IDViewer(1);

      await loadTestEnt(
        () => ent.loadEntFromClause(vc, User.loaderOptions(), cls),
        () => {
          const queryOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // no context cache. so multiple queries needed
          return [[queryOption], [queryOption, queryOption]];
        },
        false,
      );
    });

    test("loadEntXFromClause with context", async () => {
      const vc = getIDViewer(1);

      await loadTestEnt(
        () => ent.loadEntXFromClause(vc, User.loaderOptions(), cls),
        () => {
          const qOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // when there's a context cache, we only run the query once so should be the same result
          return [
            [qOption],
            [
              qOption,
              {
                "cache-hit": cacheDiagnosticKey(
                  'fields:bar,baz,foo,clause:bar=1 AND baz="baz"',
                ),
                tableName: options.tableName,
              },
            ],
          ];
        },
        true,
      );
    });

    test("loadEntXFromClause without context", async () => {
      const vc = new IDViewer(1);

      await loadTestEnt(
        () => ent.loadEntXFromClause(vc, User.loaderOptions(), cls),
        () => {
          const queryOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };
          // no context cache. so multiple queries needed
          return [[queryOption], [queryOption, queryOption]];
        },
        false,
      );
    });
  });

  describe("loadEnts", () => {
    beforeEach(async () => {
      const fields: Data[] = [1, 2, 3].map((id) => {
        return {
          bar: id,
          baz: "baz",
          foo: "foo",
        };
      });
      await createRows(fields, selectOptions.tableName);
    });

    test("with context", async () => {
      const vc = getIDViewer(1);
      const ents = await ent.loadEntsList(vc, User.loaderOptions(), 1, 2, 3);

      // only loading self worked because of privacy
      expect(ents.length).toBe(1);
      expect(ents[0].id).toBe(1);

      const options = {
        ...User.loaderOptions(),
        clause: clause.IntegerIn("bar", [1, 2, 3]),
      };
      const expQueries = [
        {
          query: buildQuery(options),
          values: options.clause.values(),
        },
      ];

      validateQueries(expQueries);

      // reload each of these in a different place
      await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      const cacheHits = [
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 1, User.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 2, User.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 3, User.loaderOptions()),
          ),
        },
      ];
      const expQueries2 = [...expQueries, ...cacheHits];
      validateQueries(expQueries2);

      // reload all
      await ent.loadEnts(vc, User.loaderOptions(), 1, 2, 3);

      // more ent cache hits
      validateQueries([...expQueries2, ...cacheHits]);
    });

    test("without context", async () => {
      const vc = new IDViewer(1);
      const ents = await ent.loadEntsList(vc, User.loaderOptions(), 1, 2, 3);

      // only loading self worked because of privacy
      expect(ents.length).toBe(1);
      expect(ents[0].id).toBe(1);

      const options = {
        ...User.loaderOptions(),
        clause: clause.IntegerIn("bar", [1, 2, 3]),
      };
      const inQuery = {
        query: buildQuery(options),
        values: options.clause.values(),
      };
      const expQueries = [inQuery];

      validateQueries(expQueries);

      // add each clause.Eq for the one-offs
      const ids = [1, 2, 3];
      let expQueries2 = expQueries.concat();
      ids.map((id) => {
        let cls = clause.Eq("bar", id);
        let options = {
          ...User.loaderOptions(),
          clause: cls,
        };
        expQueries2.push({
          query: buildQuery(options),
          values: options.clause.values(),
        });
      });

      // reload each of these in a different place
      await Promise.all([
        ent.loadEnt(vc, 1, User.loaderOptions()),
        ent.loadEnt(vc, 2, User.loaderOptions()),
        ent.loadEnt(vc, 3, User.loaderOptions()),
      ]);

      // should now have 3 more queries
      validateQueries(expQueries2);

      // reload all
      await ent.loadEnts(vc, User.loaderOptions(), 1, 2, 3);

      const expQueries3 = expQueries2.concat(inQuery);

      // in query added again
      validateQueries(expQueries3);
    });

    test("with no rows", async () => {
      ml.clear();
      const vc = getIDViewer(1);
      const ents = await ent.loadEntsList(
        vc,
        User.loaderOptions(),
        1,
        2,
        3,
        4,
        5,
        6,
      );
      expect(ml.logs.length).toBe(1);

      ml.clear();

      const ents2 = await ent.loadEntsList(
        vc,
        User.loaderOptions(),
        1,
        2,
        3,
        4,
        5,
        6,
      );
      expect(ents2).toStrictEqual(ents);
      // ent-cache-hit all the way
      expect(ml.logs.length).toBe(6);

      ml.clear();

      try {
        await ent.loadEntX(vc, 6, User.loaderOptions());
        throw new Error(`should throw`);
      } catch (err) {
        expect((err as Error).message).toBe(
          `users:bar: couldn't find row for supplied value (lookup ${cacheDiagnosticKey(User.loaderOptions().loaderFactory.name)})`,
        );
        expect(ml.logs).toStrictEqual([
          { "ent-cache-hit": cacheDiagnosticKey("idViewer:1:users:bar::6") },
        ]);
      }
    });

    test("ent loader loadMany preserves order and errors", async () => {
      const vc = getIDViewer(1);
      const loader = ent.getEntLoader(vc, User.loaderOptions());
      const prevLimit = ent.getEntLoaderPrivacyConcurrencyLimit();
      ent.setEntLoaderPrivacyConcurrencyLimit(2);

      try {
        const results = await loader.loadMany([2, 4, 1]);
        const privacyError = results[0] as any;
        expect(privacyError).not.toBeInstanceOf(Error);
        expect(privacyError.error).toBeInstanceOf(Error);
        expect(privacyError.error.message).toBe(
          "ent 2 of type User is not visible for privacy reasons",
        );

        const missingError = results[1] as any;
        expect(missingError.error).toBeInstanceOf(Error);
        expect(missingError.error.message).toBe(
          `users:bar: couldn't find row for supplied value (lookup ${cacheDiagnosticKey(User.loaderOptions().loaderFactory.name)})`,
        );

        const entResult = results[2] as User;
        expect(entResult.id).toBe(1);
      } finally {
        ent.setEntLoaderPrivacyConcurrencyLimit(prevLimit);
      }
    });
  });

  describe("loadEnts with field privacy", () => {
    beforeEach(async () => {
      const fields: Data[] = [1, 2, 3].map((id) => {
        return {
          bar: id,
          baz: "baz",
          foo: "foo",
        };
      });
      await createRows(fields, selectOptionsContacts.tableName);
    });

    test("with context", async () => {
      const vc = getIDViewer(1);
      const ents = await ent.loadEnts(vc, Contact.loaderOptions(), 1, 2, 3);

      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);
      const contact = ents.get(1)!;

      expect(contact.id).toBe(1);
      expect(contact.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });
      expect(contact.baz).toBe("baz");
      expect(contact.foo).toBeNull();

      const options = {
        ...Contact.loaderOptions(),
        clause: clause.IntegerIn("bar", [1, 2, 3]),
      };
      const expQueries = [
        {
          query: buildQuery(options),
          values: options.clause.values(),
        },
      ];

      validateQueries(expQueries);

      // reload each of these in a different place
      await Promise.all([
        ent.loadEnt(vc, 1, Contact.loaderOptions()),
        ent.loadEnt(vc, 2, Contact.loaderOptions()),
        ent.loadEnt(vc, 3, Contact.loaderOptions()),
      ]);

      const cacheHits = [
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 1, Contact.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 2, Contact.loaderOptions()),
          ),
        },
        {
          "ent-cache-hit": cacheDiagnosticKey(
            ent.getEntKey(vc, 3, Contact.loaderOptions()),
          ),
        },
      ];
      const expQueries2 = [...expQueries, ...cacheHits];
      validateQueries(expQueries2);

      // reload all
      await ent.loadEnts(vc, Contact.loaderOptions(), 1, 2, 3);

      // more cache hits
      validateQueries([...expQueries2, ...cacheHits]);
    });

    test("without context", async () => {
      const vc = new IDViewer(1);
      const ents = await ent.loadEnts(vc, Contact.loaderOptions(), 1, 2, 3);

      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);

      const options = {
        ...Contact.loaderOptions(),
        clause: clause.IntegerIn("bar", [1, 2, 3]),
      };
      const inQuery = {
        query: buildQuery(options),
        values: options.clause.values(),
      };
      const expQueries = [inQuery];

      validateQueries(expQueries);

      // add each clause.Eq for the one-offs
      const ids = [1, 2, 3];
      let expQueries2 = expQueries.concat();
      ids.map((id) => {
        let cls = clause.Eq("bar", id);
        let options = {
          ...Contact.loaderOptions(),
          clause: cls,
        };
        expQueries2.push({
          query: buildQuery(options),
          values: options.clause.values(),
        });
      });

      // reload each of these in a different place
      await Promise.all([
        ent.loadEnt(vc, 1, Contact.loaderOptions()),
        ent.loadEnt(vc, 2, Contact.loaderOptions()),
        ent.loadEnt(vc, 3, Contact.loaderOptions()),
      ]);

      // should now have 3 more queries
      validateQueries(expQueries2);

      // reload all
      await ent.loadEnts(vc, Contact.loaderOptions(), 1, 2, 3);

      const expQueries3 = expQueries2.concat(inQuery);

      // in query added again
      validateQueries(expQueries3);
    });
  });

  describe("loadEntsFromClause", () => {
    let idResults = [1, 2, 3];
    let cls: clause.Clause;
    let options, qOption: Data;

    beforeEach(async () => {
      cls = clause.Eq("baz", "baz");
      const fields: Data[] = idResults.map((id) => {
        return {
          bar: id,
          baz: "baz",
          foo: "foo",
        };
      });
      await createRows(fields, selectOptions.tableName);

      options = {
        ...User.loaderOptions(),
        clause: cls!,
      };
      qOption = {
        query: buildQuery(options),
        values: options.clause.values(),
      };
    });

    test("with context", async () => {
      const vc = getIDViewer(1);

      const ents = await ent.loadEntsFromClause(vc, cls, User.loaderOptions());
      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);

      validateQueries([qOption]);

      const ents2 = await ent.loadEntsFromClause(vc, cls, User.loaderOptions());
      // only loading self worked because of privacy
      expect(ents2.size).toBe(1);
      expect(ents2.has(1)).toBe(true);

      validateQueries([
        qOption,
        {
          "cache-hit": cacheDiagnosticKey('fields:bar,baz,foo,clause:baz="baz"'),
          tableName: options.tableName,
        },
      ]);
    });

    test("without context", async () => {
      const vc = new IDViewer(1);

      const ents = await ent.loadEntsFromClause(vc, cls, User.loaderOptions());
      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);

      validateQueries([qOption]);

      const ents2 = await ent.loadEntsFromClause(vc, cls, User.loaderOptions());
      // only loading self worked because of privacy
      expect(ents2.size).toBe(1);
      expect(ents2.has(1)).toBe(true);

      validateQueries([qOption, qOption]);
    });
  });

  describe("loadEntsFromClause with field Privacy", () => {
    let idResults = [1, 2, 3];
    let cls: clause.Clause;
    let options, qOption: Data;

    beforeEach(async () => {
      cls = clause.Eq("baz", "baz");
      const fields: Data[] = idResults.map((id) => {
        return {
          bar: id,
          baz: "baz",
          foo: "foo",
        };
      });
      await createRows(fields, selectOptionsContacts.tableName);

      options = {
        ...Contact.loaderOptions(),
        clause: cls!,
      };
      qOption = {
        query: buildQuery(options),
        values: options.clause.values(),
      };
    });

    test("with context", async () => {
      const vc = getIDViewer(1);

      const ents = await ent.loadEntsFromClause(
        vc,
        cls,
        Contact.loaderOptions(),
      );
      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);

      validateQueries([qOption]);

      const ents2 = await ent.loadEntsFromClause(
        vc,
        cls,
        Contact.loaderOptions(),
      );
      // only loading self worked because of privacy
      expect(ents2.size).toBe(1);
      expect(ents2.has(1)).toBe(true);

      const contact = ents2.get(1)!;
      expect(contact).not.toBe(null);
      expect(contact?.id).toBe(1);
      expect(contact?.baz).toBe("baz");
      expect(contact?.foo).toBeNull();
      expect(contact?.data).toEqual({
        bar: 1,
        baz: "baz",
        foo: null,
      });

      validateQueries([
        qOption,
        {
          "cache-hit": cacheDiagnosticKey('fields:bar,baz,foo,clause:baz="baz"'),
          tableName: options.tableName,
        },
      ]);
    });

    test("without context", async () => {
      const vc = new IDViewer(1);

      const ents = await ent.loadEntsFromClause(
        vc,
        cls,
        Contact.loaderOptions(),
      );
      // only loading self worked because of privacy
      expect(ents.size).toBe(1);
      expect(ents.has(1)).toBe(true);

      validateQueries([qOption]);

      const ents2 = await ent.loadEntsFromClause(
        vc,
        cls,
        Contact.loaderOptions(),
      );
      // only loading self worked because of privacy
      expect(ents2.size).toBe(1);
      expect(ents2.has(1)).toBe(true);

      validateQueries([qOption, qOption]);
    });
  });

  describe("writes", () => {
    const fields = {
      bar: 1,
      baz: "baz",
      foo: "foo",
    };
    let options: EditRowOptions;

    beforeEach(async () => {
      options = {
        fields: fields,
        fieldsToLog: fields,
        whereClause: clause.Eq("bar", 1),
        tableName: selectOptions.tableName,
        context: ctx!, // reuse "global" context
      };

      await createDefaultRow();
    });

    const args = [
      [
        "createRow",
        // should be ent.createRow but doesn't work so changing for now
        async () => {
          // want a deep copy here...
          let options2 = options;
          options2.fields = { ...options.fields, bar: 2 };
          options2.fieldsToLog = options2.fields;
          // we need a different row so that querying after still returns one row
          return createRowForTest(options2);
        },
        () => {
          const [query, _, logValues] = buildInsertQuery({
            fields: { ...fields, bar: 2 },
            fieldsToLog: { ...fields, bar: 2 },
            tableName: selectOptions.tableName,
          });
          return { query, values: logValues };
        },
      ],
      [
        "editRow",
        // should be ent.editRow but doesn't work so changing for now
        async () => {
          // want a deep copy here...
          let options2 = options;
          options2.fields = { ...options.fields, baz: "baz3" };
          options2.fieldsToLog = options2.fields;
          // we need a different row so that querying after still returns one row
          return editRowForTest(options2);
        },
        () => {
          const [query, _, logValues] = buildUpdateQuery({
            fields: { ...fields, baz: "baz3" },
            fieldsToLog: { ...fields, baz: "baz3" },
            tableName: selectOptions.tableName,
            whereClause: clause.Eq("bar", 1),
          });
          return { query, values: logValues };
        },
      ],
      [
        "deleteRows",
        async () => {
          // this needs to be delayed apparently
          const pool = DB.getInstance().getPool();
          return ent.deleteRows(pool, options, clause.Eq("bar", 1));
        },
        () => {
          return {
            query: `DELETE FROM ${selectOptions.tableName} WHERE ${clause
              .Eq("bar", 1)
              .clause(1)}`,
            values: [1],
          };
        },
      ],
    ];

    const loadRowFromCache = async (addCtx: boolean) => {
      await testLoadRow(addCtx, true);
    };

    each(args).test("with context: %s", async (_name, writeFn, query) => {
      await loadRowFromCache(true);

      ml.clear();

      // performWrite
      // this clears the context cache
      await writeFn();
      if (typeof query === "function") {
        query = query();
      }
      validateQueries([query]);

      // The first read after the write hits the DB. The second reuses
      // even an empty result after DELETE.
      await loadRowFromCache(true);
    });

    each(args).test("without context: %s", async (_name, writeFn, query) => {
      // no context, multiple queries
      await loadRowFromCache(false);
      ml.clear();

      // performWrite
      await writeFn();

      if (typeof query === "function") {
        query = query();
      }
      validateQueries([query]);

      // this does additional queries
      await loadTestRow(
        ent.loadRow,
        (options) => {
          const queryOption = {
            query: buildQuery(options),
            values: options.clause.values(),
          };

          // no context cache so it just keeps making queries
          return [[queryOption], [queryOption, queryOption]];
        },
        false,
        true,
      );
    });
  });
}

const tables = [
  table(
    "users",
    integer("bar", { primaryKey: true }),
    text("baz"),
    text("foo"),
  ),
  table(
    "contacts",
    integer("bar", { primaryKey: true }),
    text("baz"),
    text("foo"),
  ),
  table(
    "accounts",
    integer("bar", { primaryKey: true }),
    text("baz"),
    text("foo"),
  ),
];

describe("postgres", () => {
  setupPostgres(() => tables);
  commonTests();
});

describe("sqlite", () => {
  setupSqlite(`sqlite:///ent_data_test.db`, () => tables);

  commonTests();
});
