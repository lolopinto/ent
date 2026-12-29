import { captureSQL } from "../testutils/transaction_sql";
import { randomUUID } from "crypto";
import DB, { Dialect } from "./db";
import { ID } from "./base";
import { Eq } from "./clause";
import {
  applyPrivacyPolicyForRow,
  loadCustomCount,
  AssocEdge,
  loadEntX,
  loadRow,
  loadRows,
  performRawQuery,
} from "./ent";
import { ObjectLoaderFactory } from "./loaders";
import { QueryLoaderFactory } from "./loaders/query_loader";
import { AssocEdgeLoaderFactory } from "./loaders/assoc_edge_loader";
import { withTransactionScope, withReadSnapshot } from "../action";
import { WriteOperation } from "../action/action";
import { EntChangeset } from "../action/orchestrator";
import { IntegerType } from "../schema";
import {
  BaseEnt,
  SimpleAction,
  getBuilderSchemaFromFields,
  getDbFields,
} from "../testutils/builder";
import {
  assoc_edge_config_table,
  assoc_edge_table,
  getSchemaTable,
  setupPostgres,
} from "../testutils/db/temp_db";
import { TestContext } from "../testutils/context/test_context";

class CachedAccount extends BaseEnt {
  nodeType = "CachedAccount";
}
const schema = getBuilderSchemaFromFields(
  { balance: IntegerType() },
  CachedAccount,
);
const loader = {
  tableName: "cached_accounts",
  fields: getDbFields(schema),
  key: "id",
};
const options = {
  ...loader,
  ent: CachedAccount,
  loaderFactory: new ObjectLoaderFactory(loader),
};
const context = new TestContext();
const viewer = context.getViewer();
const load = (id: ID) => loadEntX(viewer, id, options);
const create = () =>
  new SimpleAction(
    viewer,
    schema,
    new Map([["balance", 100]]),
    WriteOperation.Insert,
    null,
  ).saveX();

setupPostgres(() => [
  getSchemaTable(schema, Dialect.Postgres),
  assoc_edge_config_table(),
  assoc_edge_table("cached_account_edges"),
]);
beforeEach(() => context.cache.reset());

test.each(["raw", "parameterized"])(
  "%s SQL count registers the request cache for commit",
  async (kind) => {
    const account = await create();
    expect((await load(account.id)).data.balance).toBe(100);
    const sql = "SELECT count(*) AS count FROM cached_accounts";
    const query =
      kind === "raw"
        ? sql
        : { query: sql + " WHERE id = $1", values: [account.id] };
    await withTransactionScope(async (tx) => {
      expect(await loadCustomCount(options, query, context)).toBe(1);
      await tx.exec("UPDATE cached_accounts SET balance = 80 WHERE id = $1", [
        account.id,
      ]);
    });
    expect((await load(account.id)).data.balance).toBe(80);
  },
);

describe.each([
  "exec",
  "pool exec",
  "raw changeset",
  "query",
  "queryAll",
] as const)("%s with multiple SQL commands", (method) => {
  test.each([
    "commit",
    "callback rollback",
    "caught SQL failure",
  ])("%s preserves transaction and cache behavior", async (outcome) => {
    const account = await create();
    const otherViewer = new TestContext().getViewer();
    const abort = new Error("abort after SQL commands");
    const transaction = withTransactionScope(async (tx) => {
      expect((await load(account.id)).data.balance).toBe(100);
      expect(
        (await loadEntX(otherViewer, account.id, options)).data.balance,
      ).toBe(100);
      const sql =
        "UPDATE cached_accounts SET balance = 80; " +
        (outcome === "caught SQL failure"
          ? "SELECT unknown_column FROM cached_accounts"
          : "UPDATE cached_accounts SET balance = 70");
      const execute = () => {
        if (method === "raw changeset") {
          const action = new SimpleAction(
            viewer,
            schema,
            new Map(),
            WriteOperation.Edit,
            account,
          );
          return EntChangeset.changesetFromQueries(action.builder, [sql])
            .executor()
            .execute();
        }
        return method === "pool exec"
          ? DB.getInstance().getPool().exec(sql)
          : tx[method](sql);
      };
      if (outcome === "caught SQL failure") {
        await expect(execute()).rejects.toHaveProperty("code", "42703");
        return;
      }
      const result = await execute();
      if (method === "query" || method === "queryAll") {
        expect(result).toEqual([
          expect.objectContaining({ rowCount: 1 }),
          expect.objectContaining({ rowCount: 1 }),
        ]);
      } else if (method !== "raw changeset") {
        expect(result).toEqual({ rows: [], rowCount: 0 });
      }
      expect((await load(account.id)).data.balance).toBe(70);
      expect(
        (await loadEntX(otherViewer, account.id, options)).data.balance,
      ).toBe(70);
      if (outcome === "callback rollback") {
        throw abort;
      }
    });
    if (outcome === "commit") {
      await transaction;
    } else if (outcome === "callback rollback") {
      await expect(transaction).rejects.toBe(abort);
    } else {
      await expect(transaction).rejects.toHaveProperty("code", "42703");
    }
    expect((await load(account.id)).data.balance).toBe(
      outcome === "commit" ? 70 : 100,
    );
  });
});

test("pending multi-command exec prevents commit", async () => {
  const account = await create();
  let pending: Promise<unknown> | undefined;
  await expect(
    withTransactionScope(async (tx) => {
      pending = tx
        .exec("SELECT pg_sleep(0.02); UPDATE cached_accounts SET balance = 70")
        .catch(() => undefined);
    }),
  ).rejects.toThrow(
    "await all queries and actions inside withTransactionScope",
  );
  await pending;
  expect((await load(account.id)).data.balance).toBe(100);
});

describe.each(["query", "queryAll"] as const)(
  "%s batch mutation inputs",
  (method) => {
    const read = "SELECT * FROM cached_accounts";
    const debit = "UPDATE cached_accounts SET balance = balance - 20";
    const edit = async (sql: string, index: number) =>
      withTransactionScope(async (tx) => {
        const results = await tx[method](sql);
        if (!Array.isArray(results)) {
          throw new Error("expected multiple result sets");
        }
        const ent = await applyPrivacyPolicyForRow(
          viewer,
          options,
          results[index].rows[0],
        );
        expect(ent?.data.balance).toBe(index === 0 ? 100 : 80);
        return new SimpleAction(
          viewer,
          schema,
          new Map([["balance", ent!.data.balance - 30]]),
          WriteOperation.Edit,
          ent,
        ).saveX();
      });

    test.each([read, debit, debit + "; " + read])(
      "first read cannot feed an edit when followed by %s",
      async (tail) => {
        const account = await create();
        await expect(edit(read + "; " + tail, 0)).rejects.toThrow(
          "reload the Ent",
        );
        expect((await load(account.id)).data.balance).toBe(100);
      },
    );

    test("the final read can feed an edit after a write", async () => {
      const account = await create();
      await edit([read, debit, read].join("; "), 2);
      expect((await load(account.id)).data.balance).toBe(50);
    });
  },
);

test.each([
  "Ent",
  "row",
  "rows",
] as const)("alternating %s reads keep both results cached", async (method) => {
  const accounts = await Promise.all([create(), create()]);
  const read = (id: ID) => {
    switch (method) {
      case "Ent":
        return load(id);
      case "row":
        return loadRow({ ...loader, clause: Eq("id", id), context });
      case "rows":
        return loadRows({ ...loader, clause: Eq("id", id), context });
    }
  };
  const sql = await captureSQL(() =>
    withTransactionScope(async () => {
      for (let i = 0; i < 3; i++) {
        await read(accounts[0].id);
        await read(accounts[1].id);
      }
    }),
  );
  expect(sql).toHaveLength(2);
});

test("grouped query reads preserve existing Ent and query caches", async () => {
  const accounts = await Promise.all([create(), create()]);
  const sql = await captureSQL(() =>
    withTransactionScope(async () => {
      await load(accounts[0].id);
      const grouped = new QueryLoaderFactory({
        ...loader,
        groupCol: "id",
      }).createLoader(context);
      for (let i = 0; i < 3; i++) {
        const rows = await Promise.all(
          accounts.map((account) => grouped.load(account.id)),
        );
        expect(rows.map((group) => group.length)).toEqual([1, 1]);
        await load(accounts[0].id);
      }
    }),
  );
  expect(sql).toHaveLength(2);
  expect(sql.some((query) => query.includes("row_number()"))).toBe(true);
});

test("grouped edge reads preserve Ent, edge, and metadata caches", async () => {
  const accounts = await Promise.all([create(), create()]);
  const edgeType = randomUUID();
  await DB.getInstance()
    .getPool()
    .query(
      "INSERT INTO assoc_edge_config (edge_type, edge_name, symmetric_edge, edge_table, created_at, updated_at) VALUES ($1, 'CachedAccountToPeers', false, 'cached_account_edges', now(), now())",
      [edgeType],
    );
  const sql = await captureSQL(() =>
    withTransactionScope(async () => {
      await load(accounts[0].id);
      const grouped = new AssocEdgeLoaderFactory(
        edgeType,
        AssocEdge,
      ).createLoader(context);
      for (let i = 0; i < 3; i++) {
        expect(
          await Promise.all(
            accounts.map((account) => grouped.load(account.id)),
          ),
        ).toEqual([[], []]);
        await load(accounts[0].id);
      }
    }),
  );
  expect(sql).toHaveLength(3);
  expect(sql.some((query) => query.includes("row_number()"))).toBe(true);
});

test.each(["grouped", "clause", "edge"])(
  "final validation returns every repeated %s loader result",
  async (kind) => {
    const owner = await create();
    const edgeType = randomUUID();
    if (kind === "edge") {
      const target = await create();
      await DB.getInstance()
        .getPool()
        .query(
          "INSERT INTO assoc_edge_config (edge_type, edge_name, symmetric_edge, edge_table, created_at, updated_at) VALUES ($1, 'ValidationPeers', false, 'cached_account_edges', now(), now())",
          [edgeType],
        );
      const action = new SimpleAction(
        viewer,
        schema,
        new Map(),
        WriteOperation.Edit,
        owner,
      );
      action.builder.orchestrator.addOutboundEdge(
        target.id,
        edgeType,
        target.nodeType,
      );
      await action.saveX();
    }
    const factory =
      kind === "edge"
        ? new AssocEdgeLoaderFactory(edgeType, AssocEdge)
        : new QueryLoaderFactory({
            ...loader,
            ...(kind === "grouped"
              ? { groupCol: "id" }
              : { clause: Eq("id", owner.id) }),
          });
    const ids =
      kind === "clause" ? [owner.id, owner.id] : [owner.id, randomUUID(), owner.id];
    const expected = kind === "clause" ? [1, 1] : [1, 0, 1];
    const readBatch = async () => {
      const reader = factory.createLoader(context);
      const groups = await Promise.all(ids.map((id) => reader.load(id)));
      return groups.map((rows) => rows.length);
    };
    let finalCounts: number[] | undefined;
    await withTransactionScope(async () => {
      expect(await readBatch()).toEqual(expected);
      const action = Object.assign(
        new SimpleAction(
          viewer,
          schema,
          new Map([["balance", 80]]),
          WriteOperation.Edit,
          await load(owner.id),
        ),
        {
          async validateBeforeCommit() {
            finalCounts = await readBatch();
          },
        },
      );
      await action.saveX();
    });
    expect(finalCounts).toEqual(expected);
    expect((await load(owner.id)).data.balance).toBe(80);
  },
);

test.each([
  "query",
  "queryAll",
  "exec",
  "pool",
  "raw",
] as const)("%s SQL invalidates cached reads even for SELECT", async (method) => {
  const accounts = await Promise.all([create(), create()]);
  const sql = await captureSQL(() =>
    withTransactionScope(async (tx) => {
      await load(accounts[0].id);
      await load(accounts[1].id);
      const read = tx.readLocal("key", () => ({}));
      if (method === "pool") {
        await DB.getInstance().getPool().query("SELECT 1");
      } else if (method === "raw") {
        await performRawQuery("SELECT 1", []);
      } else {
        await tx[method]("SELECT 1");
      }
      expect(tx.readLocal("key", () => ({}))).not.toBe(read);
      await load(accounts[0].id);
      await load(accounts[1].id);
    }),
  );
  expect(sql).toHaveLength(5);
});

test("ordinary action writes invalidate every viewer's scoped cache", async () => {
  const account = await create();
  const otherViewer = new TestContext().getViewer();
  await withTransactionScope(async (tx) => {
    const attempt = tx.local("key", () => ({}));
    const read = tx.readLocal("key", () => ({}));
    const current = await load(account.id);
    expect(tx.readLocal("key", () => ({}))).toBe(read);
    expect(
      (await loadEntX(otherViewer, account.id, options)).data.balance,
    ).toBe(100);
    await new SimpleAction(
      viewer,
      schema,
      new Map([["balance", 80]]),
      WriteOperation.Edit,
      current,
    ).saveX();
    expect(tx.local("key", () => ({}))).toBe(attempt);
    expect(tx.readLocal("key", () => ({}))).not.toBe(read);
    expect((await load(account.id)).data.balance).toBe(80);
    expect(
      (await loadEntX(otherViewer, account.id, options)).data.balance,
    ).toBe(80);
  });
});

test("concurrent custom SQL and Ent loads reuse one snapshot without retiring readers", async () => {
  const account = await create();
  const outside = await load(account.id);
  const statements = await captureSQL(() =>
    withReadSnapshot(async (tx) => {
      const read = tx.readLocal("viewer", () => ({}));
      const reader = options.loaderFactory.createLoader(context);
      const [, first] = await Promise.all([
        performRawQuery("SELECT 1", []),
        reader.load(account.id),
      ]);
      expect(first?.balance).toBe(100);
      await withReadSnapshot(async (nested) => {
        expect(nested.readLocal("viewer", () => ({}))).toBe(read);
        expect((await load(account.id)).data.balance).toBe(100);
      });
      expect(await reader.load(account.id)).toBe(first);
    }),
  );
  expect(statements).toHaveLength(2);
  expect(await load(account.id)).toBe(outside);
});

test.each([
  "action",
  "raw changeset",
])("a snapshot rejects a %s before writing", async (kind) => {
  const publish = jest.fn();
  const snapshot = withReadSnapshot(async (tx) => {
    tx.afterCommit("ledger", publish);
    const save = async () => {
      if (kind === "action") {
        return create();
      }
      const action = new SimpleAction(
        viewer,
        schema,
        new Map(),
        WriteOperation.Insert,
        null,
      );
      return EntChangeset.changesetFromQueries(action.builder, ["SELECT 1"])
        .executor()
        .execute();
    };
    await expect(save()).rejects.toThrow("read snapshot");
  });
  await expect(snapshot).rejects.toThrow("read snapshot");
  expect(publish).not.toHaveBeenCalled();
});
