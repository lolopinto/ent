import DB, { SyncQueryer } from "../core/db";
import { TestContext } from "../testutils/context/test_context";
import { RawQueryOperation } from "./operations";
import { Builder } from "./action";
import { Ent } from "../core/base";
import { executeOperations } from "./executor";

afterEach(() => {
  jest.restoreAllMocks();
});

function run(failAt?: string, cleanupFails = false, context?: TestContext) {
  const events: string[] = [];
  const primary = new Error("primary");
  async function step(name: string) {
    events.push(name);
    if (name === failAt) {
      throw primary;
    }
    if (cleanupFails && ["ROLLBACK", "release"].includes(name)) {
      throw new Error(name);
    }
  }
  const client = {
    query: step,
    release: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await step("release");
    },
  };
  jest.spyOn(DB, "getInstance").mockReturnValue({
    getNewClient: async () => client,
  } as unknown as DB);
  const promise = executeOperations(
    {
      preFetch: () => step("pre"),
      prepareObservers: () => step("refresh"),
      postFetch: () => step("post"),
      executeObservers: () => step("observe"),
      *[Symbol.iterator]() {
        yield { performWrite: () => step("write") };
      },
    } as unknown as Parameters<typeof executeOperations>[0],
    context,
  );
  return { events, primary, promise };
}

test("awaits release before observers", async () => {
  const { events, promise } = run();
  await promise;
  expect(events).toEqual([
    "pre",
    "BEGIN",
    "write",
    "refresh",
    "COMMIT",
    "post",
    "release",
    "observe",
  ]);
});

test.each([
  ["pre", ["pre"]],
  ["BEGIN", ["pre", "BEGIN"]],
  ["write", ["pre", "BEGIN", "write", "ROLLBACK"]],
  ["refresh", ["pre", "BEGIN", "write", "refresh", "ROLLBACK"]],
  ["COMMIT", ["pre", "BEGIN", "write", "refresh", "COMMIT", "ROLLBACK"]],
  ["post", ["pre", "BEGIN", "write", "refresh", "COMMIT", "post"]],
] as const)("only rolls back an open transaction after %s fails", async (phase, steps) => {
  const { events, promise, primary } = run(phase);
  await expect(promise).rejects.toBe(primary);
  expect(events).toEqual([...steps, "release"]);
});

test("failed rollback and release preserve the write failure", async () => {
  const { events, promise, primary } = run("write", true);
  await expect(promise).rejects.toBe(primary);
  expect(events.slice(-2)).toEqual(["ROLLBACK", "release"]);
});

test.each([
  "COMMIT",
  "ROLLBACK",
])("invalidates cached reads at %s", async (end) => {
  const ctx = new TestContext();
  const { events, promise } = run(
    end === "ROLLBACK" ? "write" : undefined,
    false,
    ctx,
  );
  jest.spyOn(ctx.cache, "clearCache").mockImplementation(() => {
    events.push("clear");
  });
  if (end === "ROLLBACK") {
    await expect(promise).rejects.toThrow("primary");
  } else {
    await promise;
  }
  expect(events[events.indexOf(end) + 1]).toBe("clear");
});

test("raw operations invalidate after each successful statement on both drivers", async () => {
  const ctx = new TestContext();
  const clear = jest.spyOn(ctx.cache, "clearCache");
  const op = new RawQueryOperation({} as Builder<Ent>, [
    "DELETE FROM items",
    { query: "DELETE FROM other_items", values: [] },
  ]);
  const client = {
    query: jest.fn(),
    execSync: jest.fn(),
  } as unknown as SyncQueryer;
  await op.performWrite(client, ctx);
  expect(clear).toHaveBeenCalledTimes(2);
  op.performWriteSync(client, ctx);
  expect(clear).toHaveBeenCalledTimes(4);
});
