import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WriteOperation } from "../action/action";
import { IntegerType } from "../schema";
import {
  BaseEnt,
  SimpleAction,
  getBuilderSchemaFromFields,
  getDbFields,
} from "../testutils/builder";
import { TestContext } from "../testutils/context/test_context";
import { getSchemaTable } from "../testutils/db/temp_db";
import DB, { Dialect, openSQLite } from "./db";
import { loadCustomCount, loadEntX } from "./ent";
import { ObjectLoaderFactory } from "./loaders";
import {
  getTransactionScope,
  withReadSnapshot,
  withTransactionScope,
  type ScopeValidationContext,
} from "./transaction";

class Account extends BaseEnt {
  nodeType = "Account";
}
const schema = getBuilderSchemaFromFields({ balance: IntegerType() }, Account);
const table = { tableName: "accounts", fields: getDbFields(schema), key: "id" };
const options = {
  ...table,
  ent: Account,
  loaderFactory: new ObjectLoaderFactory(table),
};
const context = new TestContext();
const viewer = context.getViewer();
const load = (id: Account["id"]) => loadEntX(viewer, id, options);
const make = (balance: number, current: Account | null = null) =>
  new SimpleAction(
    viewer,
    schema,
    new Map([["balance", balance]]),
    current ? WriteOperation.Edit : WriteOperation.Insert,
    current,
  );
const balances = async () =>
  (
    await DB.getInstance()
      .getPool()
      .queryAll("SELECT balance FROM accounts ORDER BY balance")
  ).rows.map((row) => row.balance);

const previous = process.env.DB_CONNECTION_STRING;
let dir: string;
function open(file = ":memory:") {
  DB.initDB({ connectionString: "sqlite:///" + file });
  DB.getInstance()
    .getSQLiteClient()
    .execSync(getSchemaTable(schema, Dialect.SQLite).create());
}

beforeEach(() => {
  delete process.env.DB_CONNECTION_STRING;
  context.cache.reset();
  dir = mkdtempSync(join(tmpdir(), "ent-scopes-"));
});
afterEach(async () => {
  await DB.instance?.endPool();
  rmSync(dir, { recursive: true, force: true });
  if (previous !== undefined) {
    process.env.DB_CONNECTION_STRING = previous;
  }
});

test("SQLite clears a request cache reached only by a custom SQL count", async () => {
  open();
  const account = await make(100).saveX();
  expect((await load(account.id)).data.balance).toBe(100);
  await withTransactionScope(async (tx) => {
    const query = {
      query: "SELECT count(*) AS count FROM accounts WHERE id = ?",
      values: [account.id],
    };
    expect(await loadCustomCount(options, query, context)).toBe(1);
    await tx.exec("UPDATE accounts SET balance = 80 WHERE id = ?", [account.id]);
  });
  expect((await load(account.id)).data.balance).toBe(80);
});

test("SQLite scopes include action graphs, later saves and final reads before publishing", async () => {
  open();
  const seen: string[] = [];
  const handle = DB.getInstance().getSQLiteClient().db;
  const original = await make(100).saveX();
  await load(original.id);
  await withTransactionScope(async (tx) => {
    expect(tx.isolationLevel).toBe("serializable");
    const current = await load(original.id);
    const edit = Object.assign(make(80, current), {
      requiresTransactionScope: () => "serializable" as const,
      async validateBeforeCommit(check: ScopeValidationContext) {
        expect(handle.prepare("PRAGMA query_only").get()?.query_only).toBe(1);
        expect(await balancesThrough(check)).toEqual([10, 50]);
        expect((await load(original.id)).data.balance).toBe(50);
        expect(
          await loadCustomCount(
            options,
            {
              query: "SELECT count(*) AS count FROM accounts WHERE balance = ?",
              values: [50],
            },
            context,
          ),
        ).toBe(1);
        seen.push("checked");
      },
    });
    edit.getTriggers = () => [{ changeset: () => make(10).changeset() }];
    edit.getObservers = () => [
      {
        async observe() {
          seen.push("observer");
        },
      },
    ];
    const saved = await edit.saveX();
    expect(saved.data.balance).toBe(80);
    await withReadSnapshot(async (joined) => {
      expect(joined).toBe(tx);
      expect(await balances()).toEqual([10, 80]);
    });
    await withTransactionScope(
      async (joined) => {
        expect(joined).toBe(tx);
        await make(50, await load(saved.id)).saveX();
      },
      { join: true },
    );
    tx.afterCommit("notify", async () => {
      seen.push((await withReadSnapshot(balances)).join(","));
    });
    expect(seen).toEqual([]);
  });
  expect(seen).toEqual(["checked", "10,50", "observer"]);
  expect((await load(original.id)).data.balance).toBe(50);
});

async function balancesThrough(check: ScopeValidationContext) {
  const { rows } = await check.query(
    "SELECT balance FROM accounts ORDER BY balance",
  );
  return rows.map((row) => row.balance);
}

test.each(["ordinary", "scoped"])(
  "%s SQLite observers see AFTER trigger values for inserts, edits and child changesets",
  async (mode) => {
    open();
    const sqlite = DB.getInstance().getSQLiteClient();
    for (const event of ["INSERT", "UPDATE"]) {
      sqlite.execSync(`CREATE TRIGGER adjust_${event} AFTER ${event} ON accounts
        WHEN NEW.balance IN (20, 40, 60)
        BEGIN UPDATE accounts SET balance = NEW.balance + 10 WHERE id = NEW.id; END`);
    }

    const observed: number[] = [];
    function observe(action: SimpleAction<Account>) {
      action.getObservers = () => [
        {
          async observe(builder) {
            observed.push((await builder.editedEntX()).data.balance);
          },
        },
      ];
      return action;
    }
    const write = async () => {
      const parent = observe(make(20));
      parent.getTriggers = () => [
        { changeset: () => observe(make(40)).changeset() },
      ];
      const created = await parent.saveX();
      expect(created.data.balance).toBe(30);
      const edited = await observe(make(60, created)).saveX();
      expect(edited.data.balance).toBe(70);
      if (mode === "scoped") {
        expect(observed).toEqual([]);
      }
    };
    if (mode === "scoped") {
      await withTransactionScope(write);
    } else {
      await write();
    }
    // Observer exceptions are logged, so assert their results after commit.
    expect(await balances()).toEqual([50, 70]);
    expect(observed.sort((a, b) => a - b)).toEqual([30, 50, 70]);
  },
);

test("SQLite validation failures discard writes and callbacks and restore the handle", async () => {
  open();
  const notify = jest.fn();
  await expect(
    withTransactionScope(async (tx) => {
      tx.afterCommit("notify", notify);
      await Object.assign(make(25), {
        async validateBeforeCommit(check: ScopeValidationContext) {
          expect(await balancesThrough(check)).toEqual([25]);
          throw new Error("reject balance");
        },
      }).saveX();
    }),
  ).rejects.toThrow("reject balance");
  expect(notify).not.toHaveBeenCalled();
  expect(await balances()).toEqual([]);
  await make(35).saveX();
  expect(await balances()).toEqual([35]);
});

test("unrelated requests wait across awaits and never join a rolled back transaction", async () => {
  open();
  const db = DB.getInstance();
  const pool = db.getPool();
  const sync = db.getSQLiteClient();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const writer = withTransactionScope(async () => {
    await make(10).saveX();
    expect(() => db.getSQLiteClient()).toThrow();
    await expect(pool.query("SELECT 1")).rejects.toThrow();
    started();
    await gate;
    expect(await balances()).toEqual([10]);
    throw new Error("cancel");
  });
  await Promise.race([ready, writer]);
  const read = balances();
  const write = make(30).saveX();
  const next = withTransactionScope(async () => {
    await make(20).saveX();
  });
  try {
    expect(() => sync.querySync("SELECT balance FROM accounts")).toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    resume();
  }
  await expect(writer).rejects.toThrow("cancel");
  expect(await read).toEqual([]);
  await Promise.all([write, next]);
  expect(await balances()).toEqual([20, 30]);
});

test("SQLite starts a write transaction before reads and serializes independent edits", async () => {
  open();
  const { id } = await make(100).saveX();
  const debit = (amount: number) =>
    withTransactionScope(async () => {
      const current = await load(id);
      await new Promise((resolve) => setImmediate(resolve));
      await make(current.data.balance - amount, current).saveX();
    });
  await Promise.all([debit(20), debit(30)]);
  expect(await balances()).toEqual([50]);
});

test("SQLite handles caught failures and restores the original connection settings", async () => {
  open();
  const sqlite = DB.getInstance().getSQLiteClient();
  sqlite.execSync("PRAGMA busy_timeout = 123");
  // A native SQLite error can belong to the Jest realm that loaded the driver first.
  await expect(
    withTransactionScope(async (tx) => {
      await make(5).saveX();
      await tx.exec("UPDATE missing SET balance = 10").catch(() => {});
    }),
  ).rejects.toMatchObject({ message: expect.stringContaining("missing") });
  await expect(
    withReadSnapshot(async (tx) => {
      expect(tx.readOnly).toBe(true);
      await tx.exec("DELETE FROM accounts").catch(() => {});
    }),
  ).rejects.toThrow(/readonly|read.only/i);
  expect(sqlite.querySync("PRAGMA busy_timeout").rows[0].timeout).toBe(123);
  expect(sqlite.querySync("PRAGMA query_only").rows[0].query_only).toBe(0);
  expect(await balances()).toEqual([]);
  await withTransactionScope(async () => {
    await make(10).saveX();
  });
});

test("SQLite snapshots keep a stable view across external commits", async () => {
  const file = join(dir, "accounts.db");
  open(file);
  const other = openSQLite(file);
  try {
    await make(100).saveX();
    await withReadSnapshot(async (tx) => {
      expect(await balances()).toEqual([100]);
      other.exec("UPDATE accounts SET balance = 80");
      expect(await withReadSnapshot(balances)).toEqual([100]);
      expect(getTransactionScope()).toBe(tx);
    });
    expect(await balances()).toEqual([80]);
  } finally {
    other.close();
  }
});

test("SQLite busy retries yield to other connections and run the callback only after BEGIN", async () => {
  const file = join(dir, "busy.db");
  open(file);
  const other = openSQLite(file);
  try {
    other.exec("BEGIN IMMEDIATE");
    const work = jest.fn(async () => getTransactionScope()!.attempt);
    await expect(withTransactionScope(work)).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    });
    expect(work).not.toHaveBeenCalled();
    const released = new Promise<void>((resolve) => {
      setTimeout(() => {
        other.exec("ROLLBACK");
        resolve();
      }, 0);
    });
    expect(await withTransactionScope(work, { maxRetries: 3 })).toBeGreaterThan(
      0,
    );
    await released;
    expect(work).toHaveBeenCalledTimes(1);
  } finally {
    other.close();
  }
});

test("deferred foreign key failures roll back validated actions before observers run", async () => {
  open();
  const sqlite = DB.getInstance().getSQLiteClient();
  sqlite.execSync(
    "CREATE TABLE refs (account_id TEXT REFERENCES accounts(id) DEFERRABLE INITIALLY DEFERRED)",
  );
  const seen: string[] = [];
  await expect(
    withTransactionScope(async (tx) => {
      await Object.assign(make(20), {
        validateBeforeCommit() {
          seen.push("validated");
        },
      }).saveX();
      await tx.exec("INSERT INTO refs VALUES (?)", ["absent"]);
      tx.afterCommit("notify", () => {
        seen.push("published");
      });
    }),
  ).rejects.toMatchObject({ message: expect.stringMatching(/foreign key/i) });
  expect(seen).toEqual(["validated"]);
  expect(await balances()).toEqual([]);
  expect(sqlite.db.inTransaction).toBe(false);
  await make(30).saveX();
  expect(await balances()).toEqual([30]);
});

test("an automatic SQLite rollback cannot let a concurrent query escape the scope", async () => {
  open();
  const sqlite = DB.getInstance().getSQLiteClient();
  sqlite.execSync("CREATE TABLE entries (n INTEGER PRIMARY KEY)");
  await expect(
    withTransactionScope(async (tx) => {
      await tx.exec("INSERT INTO entries VALUES (1)");
      await Promise.all([
        tx.exec("INSERT OR ROLLBACK INTO entries VALUES (1)"),
        tx.exec("INSERT INTO entries VALUES (2)"),
      ]);
    }),
  ).rejects.toMatchObject({ message: expect.stringMatching(/unique/i) });
  expect(sqlite.queryAllSync("SELECT * FROM entries").rows).toEqual([]);
});

test("SQLite snapshot SQL cannot switch off read protection", async () => {
  open();
  await make(20).saveX();
  await expect(
    withReadSnapshot(async (tx) => {
      await tx.exec("PRAGMA query_only = OFF");
      await tx.exec("DELETE FROM accounts");
    }),
  ).rejects.toThrow(/read.only/i);
  expect(await balances()).toEqual([20]);
});
