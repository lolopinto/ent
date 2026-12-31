import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import DB, { Dialect, Postgres } from "./db";
import { withReadSnapshot, withTransactionScope } from "./transaction";

function pgClient() {
  const raw = Object.assign(new EventEmitter(), {
    query: jest.fn(async (_sql: string) => ({ rows: [], rowCount: 0 })),
    release: jest.fn(),
  });
  const connect = jest.fn((callback?: Parameters<Pool["connect"]>[0]) => {
    callback?.(undefined, raw as unknown as PoolClient, raw.release);
    return Promise.resolve(raw);
  });
  const db = new Postgres({ connect } as unknown as Pool);
  return { db, raw, connect };
}

test("pg preserves errors acquiring a client", async () => {
  const failure = new Error("checkout failed");
  const pool = {
    connect(callback: Parameters<Pool["connect"]>[0]) {
      callback(failure, undefined, jest.fn());
    },
  };
  await expect(new Postgres(pool as unknown as Pool).newClient()).rejects.toBe(
    failure,
  );
});

test("pg listens through checkout and discards a client on its first error", async () => {
  const { db, raw, connect } = pgClient();
  const failure = new Error("connection lost");
  connect.mockImplementationOnce((callback) => {
    callback?.(undefined, raw as unknown as PoolClient, raw.release);
    // pg-pool removes its idle listener before invoking the callback.
    raw.emit("error", failure);
    return Promise.resolve(raw);
  });
  const client = await db.newClient();
  raw.emit("error", new Error("connection closed"));
  await expect(client.query("SELECT 1")).rejects.toBe(failure);
  await expect(client.queryAll("SELECT 2")).rejects.toBe(failure);
  await expect(client.exec("UPDATE users SET name = 'test'")).rejects.toBe(
    failure,
  );
  expect(raw.query).not.toHaveBeenCalled();
  await client.release(false);
  expect(raw.release).toHaveBeenCalledWith(failure);
  expect(raw.listenerCount("error")).toBe(0);
});

test("pg removes only the checkout listener on every release", async () => {
  const { db, raw } = pgClient();
  const external = jest.fn();
  raw.on("error", external);
  for (let i = 0; i < 2; i++) {
    const client = await db.newClient();
    expect(raw.listenerCount("error")).toBe(2);
    await client.query("SELECT 1");
    await client.release();
    expect(raw.listeners("error")).toEqual([external]);
    expect(raw.release).toHaveBeenLastCalledWith(undefined);
  }
});

describe("pg errors in transaction scopes", () => {
  const original = DB.instance;
  afterEach(() => {
    DB.instance = original;
  });

  function checkout() {
    const fixture = pgClient();
    DB.instance = {
      db: { dialect: Dialect.Postgres },
      getNewClient: () => fixture.db.newClient(),
    } as unknown as DB;
    return fixture;
  }

  test.each([
    withTransactionScope,
    withReadSnapshot,
  ])("%p rejects a connection error between statements before sending COMMIT", async (run) => {
    const { raw } = checkout();
    const failure = new Error("connection lost");
    const publish = jest.fn();
    await expect(
      run(async (tx) => {
        tx.afterCommit("publish", publish);
        raw.emit("error", failure);
      }),
    ).rejects.toBe(failure);
    expect(raw.query).toHaveBeenCalledTimes(1); // BEGIN only
    expect(raw.release).toHaveBeenCalledWith(true);
    expect(raw.listenerCount("error")).toBe(0);
    expect(publish).not.toHaveBeenCalled();
  });

  test("a connection error after an acknowledged COMMIT cannot undo publication", async () => {
    const { raw, connect } = checkout();
    const publish = jest.fn();
    const failure = new Error("connection lost");
    raw.query.mockImplementation(async (sql) => {
      if (sql === "COMMIT") {
        // Acknowledged by pg before control returns to the caller.
        queueMicrotask(() => raw.emit("error", failure));
      }
      return { rows: [], rowCount: 0 };
    });
    await withTransactionScope(
      async (tx) => {
        tx.afterCommit("publish", publish);
      },
      { maxRetries: 2 },
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(raw.release).toHaveBeenCalledWith(failure);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  test.each([
    "SELECT 1",
    "COMMIT",
  ])("an error during %s rejects the attempt without retry or publication", async (statement) => {
    const { raw, connect } = checkout();
    const failure = new Error("connection lost");
    const publish = jest.fn();
    raw.query.mockImplementation(async (sql) => {
      if (sql === statement) {
        // pg reports a socket failure on both Client and the active query.
        raw.emit("error", failure);
        throw failure;
      }
      return { rows: [], rowCount: 0 };
    });
    await expect(
      withTransactionScope(
        async (tx) => {
          tx.afterCommit("publish", publish);
          await tx.query("SELECT 1");
        },
        { maxRetries: 2 },
      ),
    ).rejects.toBe(failure);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(raw.release).toHaveBeenCalledWith(true);
    expect(raw.listenerCount("error")).toBe(0);
    expect(publish).not.toHaveBeenCalled();
  });
});
