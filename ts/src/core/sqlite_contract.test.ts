import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import DB, { Dialect } from "./db";
import { TempDB } from "../testutils/db/temp_db";

const previous = process.env.DB_CONNECTION_STRING;
beforeEach(() => {
  delete process.env.DB_CONNECTION_STRING;
});
afterEach(async () => {
  if (previous !== undefined) {
    process.env.DB_CONNECTION_STRING = previous;
  }
  await DB.instance?.endPool();
});

function open(file = "") {
  DB.initDB({ connectionString: "sqlite:///" + file });
  return DB.getInstance().getSQLiteClient();
}

test("single row queries work without parameters and report missing rows", () => {
  const db = open();
  expect(db.db.memory).toBe(true);
  expect(db.querySync("SELECT 1 AS n")).toEqual({
    rowCount: 1,
    rows: [{ n: 1 }],
  });
  expect(db.querySync("SELECT 1 WHERE 0")).toEqual({ rowCount: 0, rows: [] });
  expect(db.querySync("SELECT 1 WHERE ?", [false])).toEqual({
    rowCount: 0,
    rows: [],
  });
});

test("bound values retain their types and synchronous writes roll back", () => {
  const db = open();
  db.execSync("CREATE TABLE entries (active INTEGER, at TEXT, note TEXT)");
  const date = new Date("2026-01-01T00:00:00Z");
  const values = [true, date, null];
  const insert = () =>
    db.execSync("INSERT INTO entries VALUES (?, ?, ?)", values);
  expect(insert().rowCount).toBe(1);
  expect(values).toEqual([true, date, null]);
  expect(() =>
    db.runInTransaction(() => {
      insert();
      throw new Error("abort");
    }),
  ).toThrow("abort");
  expect(
    db.queryAllSync("SELECT * FROM entries WHERE active=?", [true]),
  ).toEqual({
    rows: [{ active: 1, at: date.toISOString(), note: null }],
    rowCount: 1,
  });
  expect(
    db.execSync("UPDATE entries SET active=0 WHERE active=0").rowCount,
  ).toBe(0);
});

test("file databases use WAL and TempDB shares the chosen SQLite adapter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ent-sqlite-"));
  const path = join(dir, "app.db");
  try {
    const db = open(path);
    const fixture = new TempDB({
      dialect: Dialect.SQLite,
      sqliteConnString: "sqlite:///" + path,
    });
    await fixture.beforeAll();
    try {
      fixture.getSqliteClient().exec("CREATE TABLE users (id INTEGER)");
      expect(db.querySync("PRAGMA journal_mode").rows[0].journal_mode).toBe(
        "wal",
      );
      expect(db.querySync("SELECT COUNT(*) AS n FROM users").rows[0].n).toBe(0);
    } finally {
      await db.close();
      await fixture.afterAll();
    }
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("query preserves DML affected counts and RETURNING rows", async () => {
  const db = open();
  db.execSync("CREATE TABLE entries (n INTEGER)");
  db.execSync("INSERT INTO entries VALUES (1), (2)");
  expect(
    await db.query("UPDATE entries SET n = 3 WHERE n = ? RETURNING n", [2]),
  ).toEqual({
    rowCount: 1,
    rows: [{ n: 3 }],
  });
  expect(await db.query("DELETE FROM entries")).toEqual({
    rowCount: 2,
    rows: [],
  });
});

test("SQLite enforces foreign keys and cascades deletes", () => {
  const db = open();
  db.execSync("CREATE TABLE parents (id INTEGER PRIMARY KEY)");
  db.execSync(
    "CREATE TABLE children (parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE)",
  );
  expect(() => db.execSync("INSERT INTO children VALUES (1)")).toThrow(
    /FOREIGN KEY constraint failed/i,
  );
  db.execSync("INSERT INTO parents VALUES (1)");
  db.execSync("INSERT INTO children VALUES (1)");
  db.execSync("DELETE FROM parents WHERE id = 1");
  expect(db.queryAllSync("SELECT * FROM children").rows).toEqual([]);
});

test("SQLite rejects out-of-range BigInts before writing either sign", () => {
  const db = open();
  db.execSync("CREATE TABLE numbers (n INTEGER)");
  const limit = 1n << 63n;
  for (const n of [-limit, limit - 1n]) {
    expect(db.querySync("SELECT CAST(? AS TEXT) AS n", [n]).rows).toEqual([
      { n: n.toString() },
    ]);
  }
  for (const n of [limit, -limit - 1n]) {
    expect(() => db.execSync("INSERT INTO numbers VALUES (?)", [n])).toThrow(
      /bigint/i,
    );
  }
  expect(db.queryAllSync("SELECT * FROM numbers").rows).toEqual([]);
});

test("SQLite waits up to five seconds for a concurrent writer", () => {
  expect(open().querySync("PRAGMA busy_timeout").rows[0].timeout).toBe(5000);
});

for (const method of ["querySync", "execSync", "queryAllSync"] as const) {
  for (const [name, placeholder, value] of [
    ["empty nested list", "?", []],
    ["nested list", "?", [42]],
    ["named binding with an out-of-range bigint", ":v", { v: 1n << 63n }],
  ] as const) {
    test(method + " rejects " + name + " before writing", () => {
      const db = open();
      db.execSync("CREATE TABLE q (n INTEGER)");
      const returning = method === "execSync" ? "" : " RETURNING n";
      const sql = "INSERT INTO q VALUES (" + placeholder + ")" + returning;
      expect(() => db[method](sql, [value])).toThrow();
      expect(db.queryAllSync("SELECT n FROM q").rows).toEqual([]);
    });
  }

  test(
    method +
      " rejects missing parameters before writing and accepts explicit null",
    () => {
      const db = open();
      db.execSync("CREATE TABLE q (v TEXT)");
      const sql =
        "INSERT INTO q VALUES (?)" +
        (method === "queryAllSync" ? " RETURNING v" : "");
      expect(() => db[method](sql, [])).toThrow();
      expect(() => db[method](sql)).toThrow();
      expect(db.querySync("SELECT count(*) AS n FROM q").rows).toEqual([
        { n: 0 },
      ]);
      db[method](sql, [null]);
      db[method](sql, [Buffer.from([1, 2])]);
      expect(
        db.queryAllSync("SELECT v FROM q WHERE '?' = '?' ORDER BY rowid", []).rows,
      ).toEqual([{ v: null }, { v: Buffer.from([1, 2]) }]);
    },
  );
}
