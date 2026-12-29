import DB, { Client, Dialect } from "./db";
import {
  withReadSnapshot,
  withTransactionScope,
  getTransactionScope,
} from "./transaction";
import { getTransactionState } from "./transaction_context";

describe("scoped transaction lifecycle", () => {
  const originalInstance = DB.instance;
  let clients: Client[];
  let queries: string[];
  let behavior: (sql: string) => Promise<any>;
  beforeEach(() => {
    clients = [];
    queries = [];
    behavior = async () => ({ rows: [], rowCount: 0 });
    DB.instance = {
      db: { dialect: Dialect.Postgres },
      async getNewClient() {
        const query = jest.fn(async (sql: string) => {
          queries.push(sql);
          return behavior(sql);
        });
        const client = {
          query,
          queryAll: query,
          exec: query,
          release: jest.fn(),
        };
        clients.push(client);
        return client;
      },
    } as unknown as DB;
  });
  afterEach(() => {
    DB.instance = originalInstance;
  });

  test("joining shares the owner's attempt and retries only the complete command", async () => {
    const published: number[] = [];
    const key = Symbol("fund");
    const states: object[] = [];
    const conflict = Object.assign(new Error("retry"), { code: "40001" });
    const original = jest.fn();
    await withTransactionScope(
      async (tx) => {
        const state = tx.local(key, () => ({}));
        states.push(state);
        expect(tx.readOnly).toBe(false);
        const read = tx.readLocal(key, () => ({}));
        expect(read).not.toBe(state);
        tx.afterCommit(key, original);
        await withTransactionScope(
          async (joined) => {
            expect(joined).toBe(tx);
            expect(joined.local(key, () => null)).toBe(state);
            expect(joined.readLocal(key, () => null)).toBe(read);
            joined.afterCommit(key, async () => {
              await Promise.resolve();
              published.push(joined.attempt);
            });
            await joined.query("SELECT 1");
            expect(joined.readLocal(key, () => null)).toBeNull();
            expect(joined.local(key, () => null)).toBe(state);
            if (!joined.attempt) {
              throw conflict;
            }
          },
          { join: true, maxRetries: 4 },
        );
        expect(published).toEqual([]);
      },
      { maxRetries: 1 },
    );
    expect(new Set(states).size).toBe(2);
    expect(original).not.toHaveBeenCalled();
    expect(published).toEqual([1]);
    expect(queries).toEqual([
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
      "SELECT 1",
      "ROLLBACK",
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
      "SELECT 1",
      "COMMIT",
    ]);
  });

  test("caught joined failures abort the owner and cannot add retries", async () => {
    const error = Object.assign(new Error("conflict"), { code: "40001" });
    const publish = jest.fn();
    await expect(
      withTransactionScope(async (tx) => {
        tx.afterCommit("ledger", publish);
        await expect(
          withTransactionScope(
            async () => {
              throw error;
            },
            { join: true, maxRetries: 3 },
          ),
        ).rejects.toBe(error);
      }),
    ).rejects.toBe(error);
    expect(clients).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
    expect(queries).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE", "ROLLBACK"]);
  });

  test("only compatible helpers join and reads inherit the writer's view", async () => {
    const work = jest.fn();
    await withTransactionScope(async (tx) => {
      await expect(withTransactionScope(work)).rejects.toThrow("nested");
      await expect(
        withTransactionScope(work, {
          join: true,
          isolationLevel: "read committed",
        }),
      ).rejects.toThrow("isolation");
      expect(await withReadSnapshot(async (inner) => inner)).toBe(tx);
    });
    await withTransactionScope(
      async (tx) => {
        await expect(
          withTransactionScope(work, { join: true }),
        ).rejects.toThrow("isolation");
        await expect(withReadSnapshot(work)).rejects.toThrow("stable");
        expect(
          await withTransactionScope(async (inner) => inner, {
            join: true,
            isolationLevel: "read committed",
          }),
        ).toBe(tx);
      },
      { isolationLevel: "read committed" },
    );
    await withReadSnapshot(async (tx) => {
      expect(tx.readOnly).toBe(true);
      expect(tx.isolationLevel).toBe("repeatable read");
      await expect(withTransactionScope(work, { join: true })).rejects.toThrow(
        "cannot start a write",
      );
      expect(await withReadSnapshot(async (inner) => inner)).toBe(tx);
    });
    expect(work).not.toHaveBeenCalled();
    expect(clients).toHaveLength(3);
  });

  test("snapshot data survives queries, expires on close and publishes after release", async () => {
    const published = jest.fn();
    const create = jest.fn(() => undefined);
    const snapshot = await withReadSnapshot(async (tx) => {
      tx.readLocal("key", create);
      await tx.query("SELECT 1");
      tx.readLocal("key", create);
      tx.afterCommit(1, () => {
        throw Object.assign(new Error("observer"), { code: "40001" });
      });
      tx.afterCommit(2, () =>
        published(
          getTransactionScope(),
          (clients[0].release as jest.Mock).mock.calls.length,
        ),
      );
      return tx;
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(queries).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(published).toHaveBeenCalledWith(undefined, 1);
    expect(() => snapshot.local(1, create)).toThrow("outside");
    expect(() => snapshot.readLocal(1, create)).toThrow("outside");
    expect(() => snapshot.afterCommit(1, published)).toThrow("outside");
  });

  test("a snapshot can handle a missing resource but cannot recover a failed query", async () => {
    const missing = new Error("not visible");
    const denied = async () => {
      throw missing;
    };
    await withReadSnapshot(async (tx) => {
      await expect(withReadSnapshot(denied)).rejects.toBe(missing);
      await tx.query("SELECT 1");
    });
    const error = new Error("database error");
    behavior = async (sql) => {
      if (sql === "SELECT broken") {
        throw error;
      }
    };
    await expect(
      withReadSnapshot(async () => {
        await expect(
          withReadSnapshot((tx) => tx.query("SELECT broken")),
        ).rejects.toBe(error);
      }),
    ).rejects.toBe(error);
    expect(queries).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      "SELECT 1",
      "COMMIT",
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      "SELECT broken",
      "ROLLBACK",
    ]);
  });

  test("unfinished joined work prevents commit even between queries", async () => {
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const owner = withTransactionScope(async () => {
      void withTransactionScope(async () => pending, { join: true });
    });
    await new Promise((r) => setImmediate(r));
    expect(clients[0].release).not.toHaveBeenCalled();
    release();
    await expect(owner).rejects.toThrow("await all");
    expect(queries).toContain("ROLLBACK");
  });

  test("BEGIN failure rolls back and releases without invoking callback", async () => {
    const error = new Error("begin failed");
    behavior = async (sql) => {
      if (sql.startsWith("BEGIN")) {
        throw error;
      }
    };
    const callback = jest.fn();
    await expect(withTransactionScope(callback)).rejects.toBe(error);
    expect(callback).not.toHaveBeenCalled();
    expect(queries).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE", "ROLLBACK"]);
    expect(clients[0].release).toHaveBeenCalledTimes(1);
  });

  test("rollback failure preserves original error and discards connection", async () => {
    const error = new Error("callback failed");
    behavior = async (sql) => {
      if (sql === "ROLLBACK") {
        throw new Error("rollback failed");
      }
    };
    await expect(
      withTransactionScope(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(clients[0].release).toHaveBeenCalledWith(true);
  });

  test("unknown COMMIT result is never retried or marked committed", async () => {
    const error = new Error("connection closed during COMMIT");
    behavior = async (sql) => {
      if (sql === "COMMIT") {
        throw error;
      }
    };
    const observer = jest.fn();
    const callback = jest.fn(async () => {
      getTransactionState()!.afterCommit.push(observer);
    });
    await expect(
      withTransactionScope(callback, { maxRetries: 3 }),
    ).rejects.toBe(error);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(observer).not.toHaveBeenCalled();
  });

  test.each([
    "40001",
    "40P01",
  ])("known PostgreSQL conflict %s reruns with a new scope and bounded attempts", async (code) => {
    const error = Object.assign(new Error("conflict"), { code });
    const scopes: unknown[] = [];
    const callback = jest.fn(async (scope) => {
      expect(scope.attempt).toBe(scopes.length);
      scopes.push(getTransactionState());
      expect(getTransactionScope()?.isolationLevel).toBe("serializable");
      throw error;
    });
    await expect(
      withTransactionScope(callback, { maxRetries: 2 }),
    ).rejects.toBe(error);
    expect(callback).toHaveBeenCalledTimes(3);
    expect(new Set(scopes).size).toBe(3);
    expect(
      clients.every((c) => (c.release as jest.Mock).mock.calls.length === 1),
    ).toBe(true);
  });

  test("observer/release failures never retry committed work", async () => {
    const order: string[] = [];
    const callback = jest.fn(async () => {
      getTransactionState()!.afterCommit.push(async () => {
        expect(getTransactionScope()).toBeUndefined();
        order.push("observer");
        throw Object.assign(new Error("observer failure"), { code: "40001" });
      });
      (clients[0].release as jest.Mock).mockRejectedValue(
        new Error("release failure"),
      );
      return 42;
    });
    await expect(
      withTransactionScope(callback, { maxRetries: 3 }),
    ).resolves.toBe(42);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["observer"]);
    expect(queries).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE", "COMMIT"]);
  });

  test("Bun SQL serialization errno and wrapped query errors retain retry information", async () => {
    let calls = 0;
    behavior = async (sql) => {
      if (sql === "SELECT retry" && calls++ === 0) {
        throw { code: "ERR_POSTGRES_SERVER_ERROR", errno: "40001" };
      }
      return { rows: [], rowCount: 0 };
    };
    const callback = jest.fn(async (tx) => {
      await tx.query("SELECT retry").catch(() => {
        throw new Error("wrapped query");
      });
    });
    await withTransactionScope(callback, { maxRetries: 1 });
    expect(callback).toHaveBeenCalledTimes(2);
  });

  test("unawaited in-flight queries finish before rollback and release", async () => {
    let finish!: () => void;
    const waiting = new Promise<void>((r) => {
      finish = r;
    });
    behavior = async (sql) => {
      if (sql === "SELECT slow") {
        await waiting;
      }
      return { rows: [], rowCount: 0 };
    };
    const transaction = withTransactionScope(async (tx) => {
      void tx.query("SELECT slow");
    });
    await new Promise((r) => setImmediate(r));
    expect(queries).toEqual([
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
      "SELECT slow",
    ]);
    expect(clients[0].release).not.toHaveBeenCalled();
    finish();
    await expect(transaction).rejects.toThrow("await all queries");
    expect(queries[queries.length - 1]).toBe("ROLLBACK");
    expect(clients[0].release).toHaveBeenCalledTimes(1);
  });

  test("unsupported isolation and options reject before acquiring resources", async () => {
    DB.instance.db.dialect = Dialect.SQLite;
    await expect(
      withTransactionScope(async () => {}, { isolationLevel: "read committed" }),
    ).rejects.toThrow("require PostgreSQL");
    DB.instance.db.dialect = Dialect.Postgres;
    await expect(
      withTransactionScope(async () => {}, {
        isolationLevel: "repeatable read" as any,
      }),
    ).rejects.toThrow("unsupported");
    await expect(
      withTransactionScope(async () => {}, { maxRetries: -1 }),
    ).rejects.toThrow("maxRetries");
    expect(clients).toHaveLength(0);
  });
});
