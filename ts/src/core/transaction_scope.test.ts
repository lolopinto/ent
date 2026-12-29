import { captureSQL, runWithOverlappingReads } from "../testutils/transaction_sql";
import { CustomClauseQuery } from "./query/custom_clause_query";
import DB, { Dialect } from "./db";
import { withTransactionScope } from "./transaction";
import { getTransactionState } from "./transaction_context";
import { loadEntX, loadRows, loadEdges } from "./ent";
import { ID } from "./base";
import { ObjectLoaderFactory } from "./loaders";
import { Eq } from "./clause";
import { AlwaysDenyPrivacyPolicy } from "./privacy";
import { WriteOperation } from "../action/action";
import { Transaction } from "../action/transaction";

import { BooleanType, IntegerType, UUIDType, StringType } from "../schema";
import {
  setupPostgres,
  getSchemaTable,
  assoc_edge_config_table,
  assoc_edge_table,
} from "../testutils/db/temp_db";
import {
  BaseEnt,
  getBuilderSchemaFromFields,
  SimpleAction,
  getDbFields,
} from "../testutils/builder";
import { TestContext } from "../testutils/context/test_context";

class ScopedAccount extends BaseEnt {
  nodeType = "ScopedAccount";
}
class ScopedAudit extends BaseEnt {
  nodeType = "ScopedAudit";
}
const accountSchema = getBuilderSchemaFromFields(
  {
    balance: IntegerType(),
    admin: BooleanType(),
    ownerID: UUIDType({ nullable: true }),
  },
  ScopedAccount,
);
const auditSchema = getBuilderSchemaFromFields(
  { message: StringType() },
  ScopedAudit,
);
const fields = getDbFields(accountSchema);
const loaderFactory = new ObjectLoaderFactory({
  tableName: "scoped_accounts",
  fields,
  key: "id",
});
const options = {
  tableName: "scoped_accounts",
  fields,
  ent: ScopedAccount,
  loaderFactory,
};
const context = new TestContext();
const viewer = context.getViewer();
const load = (id: ID) => loadEntX(viewer, id, options);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function barrier(n: number) {
  const gate = deferred();
  return async () => {
    if (--n === 0) {
      gate.resolve();
    }
    await gate.promise;
  };
}

class GuardedEdit extends SimpleAction<ScopedAccount> {
  requiresTransactionScope() {
    return true;
  }
}

describe("transaction-scoped actions (disposable Postgres database)", () => {
  setupPostgres(() => [
    getSchemaTable(accountSchema, Dialect.Postgres),
    getSchemaTable(auditSchema, Dialect.Postgres),
    assoc_edge_config_table(),
    assoc_edge_table("scoped_account_edges"),
  ]);
  beforeEach(() => context.cache.reset());

  const insert = (balance = 100, admin = true) =>
    new SimpleAction(
      viewer,
      accountSchema,
      new Map<string, any>([
        ["balance", balance],
        ["admin", admin],
      ]),
      WriteOperation.Insert,
      null,
    );
  const create = (balance = 100, admin = true) =>
    insert(balance, admin).saveX();
  const edit = (ent: ScopedAccount, balance: number) =>
    new GuardedEdit(
      viewer,
      accountSchema,
      new Map<string, any>([["balance", balance]]),
      WriteOperation.Edit,
      ent,
    );
  const audits = () =>
    DB.getInstance().getPool().query("SELECT * FROM scoped_audits");

  test("scope covers privacy, triggers, validators, action writes and audit changesets; observers follow outer commit", async () => {
    const account = await create();
    const observed: number[] = [];
    let scopedPid = 0;
    await withTransactionScope(async (tx) => {
      scopedPid = (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0]
        .pid;
      const action = edit(await load(account.id as string), 75);
      action.getPrivacyPolicy = () => ({
        rules: [
          {
            async apply() {
              expect(getTransactionState()).toBeDefined();
              const { rows } = await DB.getInstance()
                .getPool()
                .query("SELECT pg_backend_pid() AS pid");
              expect(rows[0].pid).toBe(scopedPid);
              return (await import("./base")).Allow();
            },
          },
        ],
      });
      action.getTriggers = () => [
        {
          async changeset() {
            expect((await load(account.id as string)).data.balance).toBe(100);
            return new SimpleAction(
              viewer,
              auditSchema,
              new Map([["message", "sale"]]),
              WriteOperation.Insert,
              null,
            ).changeset();
          },
        },
      ];
      action.getValidators = () => [
        {
          async validate() {
            expect(getTransactionState()).toBeDefined();
            expect((await load(account.id as string)).data.balance).toBe(100);
          },
        },
      ];
      action.getObservers = () => [
        {
          async observe() {
            expect(getTransactionState()).toBeUndefined();
            observed.push((await load(account.id as string)).data.balance);
          },
        },
      ];
      expect((await action.saveX()).data.balance).toBe(75);
      expect((await load(account.id as string)).data.balance).toBe(75);
      expect((await audits()).rowCount).toBe(1);
      expect(observed).toEqual([]);
    });
    expect(observed).toEqual([75]);
    expect((await audits()).rowCount).toBe(1);
  });

  test("rollback discards action, trigger audit and observers, and never primes outside caches", async () => {
    const account = await create();
    const outside = await load(account.id as string);
    const observe = jest.fn();
    await expect(
      withTransactionScope(async () => {
        const action = edit(await load(account.id as string), 30);
        action.getTriggers = () => [
          {
            changeset: () =>
              new SimpleAction(
                viewer,
                auditSchema,
                new Map([["message", "rolled back"]]),
                WriteOperation.Insert,
                null,
              ).changeset(),
          },
        ];
        action.getObservers = () => [{ observe }];
        await action.saveX();
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect((await load(account.id as string)).data.balance).toBe(100);
    expect(outside.data.balance).toBe(100);
    expect((await audits()).rowCount).toBe(0);
    expect(observe).not.toHaveBeenCalled();
  });

  test("observers and callers can read committed builder IDs without rerunning preparation", async () => {
    const effects: string[] = [];
    let action!: SimpleAction<ScopedAccount>;
    const result = await withTransactionScope(async () => {
      action = new SimpleAction(
        viewer,
        accountSchema,
        new Map<string, any>([
          ["balance", 100],
          ["admin", true],
        ]),
        WriteOperation.Insert,
        null,
      );
      action.getObservers = () => [
        {
          async observe(builder) {
            // Generated builder.getEntID() calls this same public method.
            const edited = await builder.orchestrator.getEditedData();
            effects.push(edited.id);
          },
        },
      ];
      return action.saveX();
    });
    // Assert outside the observer because observers suppress exceptions.
    expect(effects).toEqual([result.id]);
    expect((await action.builder.orchestrator.getEditedData()).id).toBe(
      result.id,
    );
    await expect(action.saveX()).rejects.toThrow("transaction scopes");
  });

  test("concurrent async flows sharing one viewer never join each other's transactions or caches", async () => {
    const account = await create();
    const written = deferred();
    const release = deferred();
    const worker = withTransactionScope(async () => {
      await edit(await load(account.id as string), 9).saveX();
      written.resolve();
      await release.promise;
      expect((await load(account.id as string)).data.balance).toBe(9);
    });
    await written.promise;
    try {
      expect((await load(account.id as string)).data.balance).toBe(100);
      await withTransactionScope(async () => {
        expect((await load(account.id as string)).data.balance).toBe(100);
      });
    } finally {
      release.resolve();
    }
    await worker;
    expect((await load(account.id as string)).data.balance).toBe(9);
  });

  test("serializable retries rebuild absolute balance updates and audit actions, preventing lost sales", async () => {
    const account = await create();
    const meet = barrier(2);
    const attempts: number[] = [];
    let observers = 0;
    const sell = (amount: number) =>
      withTransactionScope(
        async (tx) => {
          attempts.push(tx.attempt);
          const current = await load(account.id as string);
          if (tx.attempt === 0) {
            await meet();
          }
          const action = edit(current, current.data.balance - amount);
          action.getTriggers = () => [
            {
              changeset: () =>
                new SimpleAction(
                  viewer,
                  auditSchema,
                  new Map([["message", `sold ${amount}`]]),
                  WriteOperation.Insert,
                  null,
                ).changeset(),
            },
          ];
          action.getObservers = () => [
            {
              async observe() {
                observers++;
              },
            },
          ];
          await action.saveX();
        },
        { maxRetries: 3 },
      );
    await Promise.all([sell(20), sell(30)]);
    expect((await load(account.id as string)).data.balance).toBe(50);
    expect(attempts).toContain(1);
    expect((await audits()).rowCount).toBe(2);
    expect(observers).toBe(2);
  });

  test("serializable predicate conflict preserves the last admin and its audit history", async () => {
    const accounts = await Promise.all([create(), create()]);
    const removeAdmin = (
      account: ScopedAccount,
      afterRead: () => Promise<void>,
    ) =>
      withTransactionScope(
        async () => {
          const current = await load(account.id as string);
          const action = new GuardedEdit(
            viewer,
            accountSchema,
            new Map([["admin", false]]),
            WriteOperation.Edit,
            current,
          );
          action.getValidators = () => [
            {
              async validate() {
                const rows = await loadRows({
                  ...options,
                  clause: Eq("admin", true),
                  context,
                });
                await afterRead();
                if (rows.length <= 1) {
                  throw new Error("last admin");
                }
              },
            },
          ];
          action.getTriggers = () => [
            {
              changeset: () =>
                new SimpleAction(
                  viewer,
                  auditSchema,
                  new Map([["message", "removed admin"]]),
                  WriteOperation.Insert,
                  null,
                ).changeset(),
            },
          ];
          await action.saveX();
        },
        { maxRetries: 1 },
      );
    const results = await Promise.allSettled(
      runWithOverlappingReads(accounts, removeAdmin),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      results.find((r): r is PromiseRejectedResult => r.status === "rejected")
        ?.reason.message,
    ).toBe("last admin");
    expect(
      (await loadRows({ ...options, clause: Eq("admin", true), context }))
        .length,
    ).toBe(1);
    expect((await audits()).rowCount).toBe(1);
  });

  test("read committed lock contract reloads after lock and serializes absolute updates", async () => {
    const account = await create();
    const locked = deferred();
    const release = deferred();
    const first = withTransactionScope(
      async (tx) => {
        await tx.query(
          "SELECT id FROM scoped_accounts WHERE id = $1 FOR UPDATE",
          [account.id],
        );
        locked.resolve();
        await release.promise;
        const current = await load(account.id as string);
        await edit(current, current.data.balance - 20).saveX();
      },
      { isolationLevel: "read committed" },
    );
    await locked.promise;
    const secondStarted = deferred();
    const second = withTransactionScope(
      async (tx) => {
        // This cached value must be invalidated by the explicit lock query.
        expect((await load(account.id as string)).data.balance).toBe(100);
        const wait = tx.query(
          "SELECT id FROM scoped_accounts WHERE id = $1 FOR UPDATE",
          [account.id],
        );
        secondStarted.resolve();
        await wait;
        const current = await load(account.id as string);
        expect(current.data.balance).toBe(80);
        await edit(current, current.data.balance - 30).saveX();
      },
      { isolationLevel: "read committed" },
    );
    await secondStarted.promise;
    release.resolve();
    await Promise.all([first, second]);
    expect((await load(account.id as string)).data.balance).toBe(50);
  });

  test("scoped direct saves/builders/changesets fail closed and stale Ents cannot cross scopes", async () => {
    const account = await create();
    await expect(edit(account, 1).saveX()).rejects.toThrow(
      "requires withTransactionScope",
    );
    await expect(edit(account, 1).builder.saveX()).rejects.toThrow(
      "requires withTransactionScope",
    );
    await expect(edit(account, 1).changeset()).rejects.toThrow(
      "requires withTransactionScope",
    );
    await expect(
      withTransactionScope(async () => edit(account, 1).saveX()),
    ).rejects.toThrow("reload the Ent");
    const oldAction = edit(account, 1);
    await expect(
      withTransactionScope(async () => oldAction.saveX()),
    ).rejects.toThrow("cannot cross transaction scopes");
    let oldChangeset: Awaited<ReturnType<GuardedEdit["changeset"]>>;
    await withTransactionScope(async () => {
      oldChangeset = await edit(
        await load(account.id as string),
        1,
      ).changeset();
    });
    expect(() => oldChangeset!.executor()).toThrow("transaction");
    expect((await load(account.id as string)).data.balance).toBe(100);
  });

  test("privacy denial rolls back an earlier save", async () => {
    const account = await create();
    await expect(
      withTransactionScope(async () => {
        await edit(await load(account.id as string), 50).saveX();
        const deny = edit(await load(account.id as string), 1);
        deny.getPrivacyPolicy = () => AlwaysDenyPrivacyPolicy;
        await deny.saveX();
      }),
    ).rejects.toThrow("permission");
    expect((await load(account.id as string)).data.balance).toBe(100);
  });

  test("a standalone validation consumes its graph even if a second save is caught", async () => {
    await expect(
      withTransactionScope(async () => {
        const action = insert();
        await action.validX();
        await expect(action.saveX()).rejects.toThrow("create a new action");
      }),
    ).rejects.toThrow("create a new action");
    expect(
      (await DB.getInstance().getPool().query("SELECT id FROM scoped_accounts"))
        .rows,
    ).toEqual([]);
  });

  test("retained loaders reject both entry into and exit from a scope", async () => {
    const account = await create();
    const outside = loaderFactory.createLoader(context);
    await outside.load(account.id);
    await expect(
      withTransactionScope(async () => {
        await outside.load(account.id);
      }),
    ).rejects.toThrow("cannot cross transaction scopes");

    const inside = await withTransactionScope(async () => {
      const loader = loaderFactory.createLoader(context);
      await loader.load(account.id);
      return loader;
    });
    await expect(inside.load(account.id)).rejects.toThrow(
      "cannot cross transaction scopes",
    );
  });

  test("serializable action requirement rejects weaker isolation before triggers", async () => {
    const account = await create();
    const trigger = jest.fn();
    await expect(
      withTransactionScope(
        async () => {
          const action = edit(await load(account.id as string), 0);
          Object.assign(action, {
            requiresTransactionScope: () => "serializable",
          });
          action.getTriggers = () => [{ changeset: trigger }];
          await action.saveX();
        },
        { isolationLevel: "read committed" },
      ),
    ).rejects.toThrow("serializable");
    expect(trigger).not.toHaveBeenCalled();
  });

  test("a swallowed non-X validation failure still rolls back earlier writes", async () => {
    const account = await create();
    await expect(
      withTransactionScope(async () => {
        await edit(await load(account.id as string), 50).saveX();
        const invalid = edit(await load(account.id as string), 0);
        invalid.getValidators = () => [
          {
            async validate() {
              throw new Error("invalid balance");
            },
          },
        ];
        await invalid.builder.save();
      }),
    ).rejects.toThrow("invalid balance");
    expect((await load(account.id as string)).data.balance).toBe(100);
  });

  test("caught changeset preparation failure still aborts the owning scope", async () => {
    const account = await create();
    await expect(
      withTransactionScope(async () => {
        await edit(await load(account.id as string), 50).saveX();
        const invalid = edit(await load(account.id as string), 0);
        invalid.getValidators = () => [
          {
            async validate() {
              throw new Error("invalid changeset");
            },
          },
        ];
        await invalid.changeset().catch(() => {});
      }),
    ).rejects.toThrow("invalid changeset");
    expect((await load(account.id as string)).data.balance).toBe(100);
  });

  test("raw writes invalidate all transaction viewers' caches", async () => {
    const account = await create();
    const other = new TestContext();
    await withTransactionScope(async (tx) => {
      expect((await load(account.id as string)).data.balance).toBe(100);
      expect(
        (await loadEntX(other.getViewer(), account.id, options)).data.balance,
      ).toBe(100);
      await tx.query("UPDATE scoped_accounts SET balance = 12 WHERE id = $1", [
        account.id,
      ]);
      expect((await load(account.id as string)).data.balance).toBe(12);
      expect(
        (await loadEntX(other.getViewer(), account.id, options)).data.balance,
      ).toBe(12);
    });
  });

  test("edge deletion invalidates scoped edge reads and committed request reads", async () => {
    const edgeType = "9ef2a851-15a8-446d-8428-b5f11e641fec";
    await DB.getInstance()
      .getPool()
      .query(
        "INSERT INTO assoc_edge_config (edge_type, edge_name, edge_table, symmetric_edge, inverse_edge_type, created_at, updated_at) VALUES ($1, 'scoped admin', 'scoped_account_edges', false, NULL, now(), now())",
        [edgeType],
      );
    const [owner, target] = await Promise.all([create(), create()]);
    const readEdges = () => loadEdges({ id1: owner.id, edgeType, context });
    await withTransactionScope(async () => {
      const action = edit(await load(owner.id as string), 100);
      action.builder.orchestrator.addOutboundEdge(
        target.id,
        edgeType,
        target.nodeType,
      );
      await action.saveX();
    });
    expect((await readEdges()).length).toBe(1);
    await withTransactionScope(async () => {
      expect((await readEdges()).length).toBe(1);
      const action = edit(await load(owner.id as string), 100);
      action.builder.orchestrator.removeOutboundEdge(target.id, edgeType);
      await action.saveX();
      expect(await readEdges()).toEqual([]);
    });
    expect(await readEdges()).toEqual([]);
  });

  test.each([0, 1, 2])(
    "Transaction.run rejects %i actions before preparation and aborts the scope",
    async (count) => {
      const account = await create();
      const prepared = jest.fn();
      const observed = jest.fn();
      const error = "Transaction.run()";
      await expect(
        withTransactionScope(async () => {
          const current = await edit(await load(account.id), 80).saveX();
          const actions = Array.from({ length: count }, () => {
            const action = edit(current, 70);
            action.getTriggers = () => [{ changeset: prepared }];
            action.getObservers = () => [{ observe: observed }];
            return action;
          });
          await expect(new Transaction(viewer, actions).run()).rejects.toThrow(
            error,
          );
        }),
      ).rejects.toThrow(error);
      expect(prepared).not.toHaveBeenCalled();
      expect(observed).not.toHaveBeenCalled();
      expect((await load(account.id)).data.balance).toBe(100);
    },
  );

  test("parallel scoped root saves roll back, while sequential saves reload fresh state", async () => {
    const account = await create();
    await expect(
      withTransactionScope(async () => {
        const current = await load(account.id as string);
        await Promise.all([
          edit(current, 80).saveX(),
          edit(current, 70).saveX(),
        ]);
      }),
    ).rejects.toThrow("root actions");
    expect((await load(account.id as string)).data.balance).toBe(100);
    await withTransactionScope(async () => {
      await edit(await load(account.id as string), 80).saveX();
      const fresh = await load(account.id as string);
      await edit(fresh, fresh.data.balance - 30).saveX();
    });
    expect((await load(account.id as string)).data.balance).toBe(50);
  });

  test("an Ent loaded before a previous scoped save cannot feed the next root", async () => {
    const account = await create();
    await expect(
      withTransactionScope(async () => {
        const old = await load(account.id as string);
        await edit(old, 80).saveX();
        await edit(old, 70).saveX();
      }),
    ).rejects.toThrow("reload the Ent");
    expect((await load(account.id as string)).data.balance).toBe(100);
  });

  test("scoped root permits distinct trigger child changesets and releases the complete tree", async () => {
    const accounts = await Promise.all([create(), create(), create()]);
    await withTransactionScope(async () => {
      const current = await Promise.all(
        accounts.map((account) => load(account.id as string)),
      );
      const parent = edit(current[0], 90);
      parent.getTriggers = () => [
        {
          changeset: async () => [
            await edit(current[1], 80).changeset(),
            await edit(current[2], 70).changeset(),
          ],
        },
      ];
      await parent.saveX();
      await edit(await load(accounts[0].id as string), 60).saveX();
    });
    expect(
      (
        await Promise.all(accounts.map((account) => load(account.id as string)))
      ).map((account) => account.data.balance),
    ).toEqual([60, 80, 70]);
  });

  test("nested trigger saves and sibling child writes to one Ent fail closed", async () => {
    const [owner, target] = await Promise.all([create(), create()]);
    await expect(
      withTransactionScope(async () => {
        const parent = edit(await load(owner.id as string), 90);
        parent.getTriggers = () => [
          {
            async changeset() {
              const current = await load(target.id as string);
              await Promise.all([
                edit(current, 80).saveX(),
                edit(current, 70).saveX(),
              ]);
            },
          },
        ];
        await parent.saveX();
      }),
    ).rejects.toThrow("return a changeset");
    await expect(
      withTransactionScope(async () => {
        // An ordinary wrapper must not let scoped sibling children bypass checks.
        const parent = new SimpleAction(
          viewer,
          accountSchema,
          new Map([["balance", 90]]),
          WriteOperation.Edit,
          await load(owner.id as string),
        );
        parent.getTriggers = () => [
          {
            async changeset() {
              const current = await load(target.id as string);
              return [
                // Reject writes to the same row through different builders.
                await edit(current, 80).changeset(),
                await edit(current, 70).changeset(),
              ];
            },
          },
        ];
        await parent.saveX();
      }),
    ).rejects.toThrow("multiple writes to the same row");
    expect((await load(owner.id as string)).data.balance).toBe(100);
    expect((await load(target.id as string)).data.balance).toBe(100);
  });

  const makeQuery = (id: ID) =>
    new CustomClauseQuery(viewer, {
      loadEntOptions: options,
      clause: Eq("id", id),
      name: "account",
    });

  test.each([
    "raw",
    "action",
  ])("reusing a query after a %s write aborts instead of overwriting the new balance", async (mode) => {
    const { id } = await create();
    const sale = (reuse: boolean) =>
      withTransactionScope(async (tx) => {
        const query = makeQuery(id);
        const before = (await query.queryEnts())[0];
        if (mode === "raw") {
          await tx.exec(
            "UPDATE scoped_accounts SET balance=balance-20 WHERE id=$1",
            [id],
          );
        } else {
          await edit(before, before.data.balance - 20).saveX();
        }
        const after = (await (reuse ? query : makeQuery(id)).queryEnts())[0];
        expect(after.data.balance).toBe(80);
        await edit(after, after.data.balance - 30).saveX();
      });
    await expect(sale(true)).rejects.toThrow("recreate");
    expect((await load(id)).data.balance).toBe(100);
    await sale(false);
    expect((await load(id)).data.balance).toBe(50);
  });

  test("read committed locks retire a query prepared before a concurrent commit", async () => {
    const { id } = await create();
    const read = deferred();
    const isolationLevel = "read committed";
    const lock = "SELECT id FROM scoped_accounts WHERE id=$1 FOR UPDATE";
    const one = withTransactionScope(
      async (tx) => {
        await tx.query(lock, [id]);
        const a = await load(id);
        await edit(a, a.data.balance - 20).saveX();
        await read.promise;
      },
      { isolationLevel },
    );
    await expect(
      withTransactionScope(
        async (tx) => {
          const q = makeQuery(id);
          const before = (await q.queryEnts())[0];
          read.resolve();
          expect(before.data.balance).toBe(100);
          await one;
          await tx.query(lock, [id]);
          expect((await load(id)).data.balance).toBe(80);
          await q.queryEnts();
        },
        { isolationLevel },
      ),
    ).rejects.toThrow("recreate");
    expect((await load(id)).data.balance).toBe(80);
  });

  test("observed actions refresh once on the writing client and reuse the result", async () => {
    const observe = jest.fn();
    const getObservers = jest.fn(() => [{ observe }]);
    const run = async () => {
      const action = insert();
      action.getObservers = getObservers;
      const result = await action.saveX();
      expect((await action.editedEntX()).id).toBe(result.id);
    };
    expect(await captureSQL(run)).toHaveLength(1);
    expect(await captureSQL(() => withTransactionScope(run))).toHaveLength(1);
    expect(getObservers).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledTimes(2);
  });

  test("an observer factory failure cannot roll back a save", async () => {
    const result = await withTransactionScope(() => {
      const action = insert();
      action.getObservers = () => {
        throw new Error("failed to configure observers");
      };
      return action.saveX();
    });
    expect((await load(result.id)).data.balance).toBe(100);
  });

  test.each([0, 10])("graph with %d children", async (n) => {
    const run = async () => {
      const parent = insert(1);
      parent.getTriggers = () => [
        {
          changeset: async () =>
            Promise.all(
              Array.from({ length: n }, (_, i) => insert(i + 2).changeset()),
            ),
        },
      ];
      const saved = await parent.saveX();
      expect(saved.data.balance).toBe(1);
    };
    const unscoped = await captureSQL(run);
    const scoped = await captureSQL(() => withTransactionScope(run));
    // The scoped result needs one read. Empty observer lists add no reads.
    expect(unscoped).toHaveLength(0);
    expect(scoped).toHaveLength(1);
    expect(
      (await DB.getInstance().getPool().query("SELECT id FROM scoped_accounts"))
        .rowCount,
    ).toBe((n + 1) * 2);
  });

  test.each([
    "ordinary",
    "read committed",
    "serializable",
  ] as const)("pair of reciprocal triggers, %s", async (mode) => {
    // Model two reciprocal reads. 1 and 2 are the records, 3 is their join.
    const attempts: number[] = [];
    const worker = async (
      kind: number,
      attempt: number,
      afterRead: () => Promise<void>,
    ) => {
      attempts.push(attempt);
      const a = insert(kind);
      a.getTriggers = () => [
        {
          changeset: async () => {
            const existing = await loadRows({
              ...options,
              clause: Eq("balance", 3 - kind),
              context,
            });
            await afterRead();
            if (existing.length) {
              return insert(3).changeset();
            }
          },
        },
      ];
      await a.saveX();
    };
    await Promise.all(
      runWithOverlappingReads([1, 2], (kind, afterRead) =>
        mode === "ordinary"
          ? worker(kind, 0, afterRead)
          : withTransactionScope((tx) => worker(kind, tx.attempt, afterRead), {
              isolationLevel: mode,
              maxRetries: 1,
            }),
      ),
    );
    const stored = (
      await DB.getInstance()
        .getPool()
        .query("SELECT balance FROM scoped_accounts ORDER BY balance")
    ).rows.map((r) => r.balance);
    expect(attempts).toEqual(mode === "serializable" ? [0, 0, 1] : [0, 0]);
    expect(stored).toEqual(mode === "serializable" ? [1, 2, 3] : [1, 2]);
  });
});
