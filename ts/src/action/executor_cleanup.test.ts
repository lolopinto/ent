import DB from "../core/db";
import { executeOperations } from "./executor";

afterEach(() => {
  jest.restoreAllMocks();
});

function run(failAt?: string, cleanupFails = false) {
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
  const promise = executeOperations({
    preFetch: () => step("pre"),
    postFetch: () => step("post"),
    executeObservers: () => step("observe"),
    *[Symbol.iterator]() {
      yield { performWrite: () => step("write") };
    },
  } as unknown as Parameters<typeof executeOperations>[0]);
  return { events, primary, promise };
}

test("awaits release before observers", async () => {
  const { events, promise } = run();
  await promise;
  expect(events).toEqual([
    "pre",
    "BEGIN",
    "write",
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
  ["COMMIT", ["pre", "BEGIN", "write", "COMMIT", "ROLLBACK"]],
  ["post", ["pre", "BEGIN", "write", "COMMIT", "post"]],
] as const)(
  "only rolls back an open transaction after %s fails",
  async (phase, steps) => {
    const { events, promise, primary } = run(phase);
    await expect(promise).rejects.toBe(primary);
    expect(events).toEqual([...steps, "release"]);
  },
);

test("failed rollback and release preserve the write failure", async () => {
  const { events, promise, primary } = run("write", true);
  await expect(promise).rejects.toBe(primary);
  expect(events.slice(-2)).toEqual(["ROLLBACK", "release"]);
});
