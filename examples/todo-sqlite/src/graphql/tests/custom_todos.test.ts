import { Account, Todo } from "#src/ent/index";
import { expectQueryFromRoot } from "@snowtop/ent-graphql-tests";
import schema from "#src/graphql/generated/schema";
import { ChangeTodoStatusAction } from "#src/ent/todo/actions/change_todo_status_action";
import { createAccount, createTodoForSelf } from "#src/ent/testutils/util";
import { advanceBy } from "jest-date-mock";
import { DB, loadConfig } from "@snowtop/ent";
import * as fs from "fs";
import { Interval } from "luxon";

beforeAll(() => {
  const f = fs.readFileSync("src/schema/schema.sql");
  process.env.DB_CONNECTION_STRING = `sqlite:///`;

  // everything in memory for this test
  loadConfig({
    // log: "query",
  });

  const sqlite = DB.getInstance().getSQLiteClient();

  sqlite.db.exec(f.toString());
});

afterEach(() => {
  const client = DB.getInstance().getSQLiteClient();

  client.execSync("DELETE FROM todos");
});

async function createTodos(): Promise<[Account, Todo[]]> {
  const account = await createAccount();
  const texts = ["watch GOT", "take dog out", "take out trash", "call mom"];

  const todos: Todo[] = [];
  for (const text of texts) {
    // make deterministic
    advanceBy(-10);
    const todo = await createTodoForSelf({
      creatorId: account.id,
      text: text,
    });
    todos.push(todo);
  }

  return [account, todos];
}

async function performActions() {
  const [account1, todos] = await createTodos();
  expect(todos.length).toBe(4);

  const [account2, todos2] = await createTodos();
  expect(todos2.length).toBe(4);

  const [account3, todos3] = await createTodos();
  expect(todos3.length).toBe(4);

  // these 2 will get excluded
  await ChangeTodoStatusAction.create(account1.viewer, todos[0], {
    completed: true,
  }).saveX();
  await ChangeTodoStatusAction.create(account1.viewer, todos[1], {
    completed: true,
  }).saveX();

  // 1 day in the future
  advanceBy(1 * 86400 * 1000);

  await ChangeTodoStatusAction.create(account2.viewer, todos2[0], {
    completed: true,
  }).saveX();

  // 2 hours
  advanceBy(2 * 60 * 60 * 1000);

  await ChangeTodoStatusAction.create(account3.viewer, todos3[0], {
    completed: true,
  }).saveX();

  // 2 hours
  advanceBy(2 * 60 * 60 * 1000);

  await ChangeTodoStatusAction.create(account3.viewer, todos3[1], {
    completed: true,
  }).saveX();

  return account1;
}

test("closed todos last day", async () => {
  const account1 = await performActions();

  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "closed_todos_last_day",
      args: {},
    },
    ["rawCount", 3],
  );

  let lastCursor = "";
  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "closed_todos_last_day",
      args: {
        first: 2,
      },
    },
    ["rawCount", 3],
    ["pageInfo.hasNextPage", true],
    [
      "pageInfo.endCursor",
      (v: string) => {
        lastCursor = v;
      },
    ],
  );

  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "closed_todos_last_day",
      args: {
        first: 2,
        after: lastCursor,
      },
    },
    ["rawCount", 3],
    ["pageInfo.hasNextPage", false],
  );
});

test("custom todos", async () => {
  const account1 = await performActions();

  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "custom_todos",
      args: {
        completed: false,
      },
    },
    ["rawCount", 7],
  );

  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "custom_todos",
      args: {
        completed: true,
      },
    },
    ["rawCount", 5],
  );

  const start = Interval.before(new Date(), { hours: 24 })
    .start.toUTC()
    .toISO();

  let lastCursor = "";
  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "custom_todos",
      args: {
        first: 2,
        completed_date: start,
        completed: true,
      },
    },
    ["rawCount", 3],
    ["pageInfo.hasNextPage", true],
    [
      "pageInfo.endCursor",
      (v: string) => {
        lastCursor = v;
      },
    ],
  );

  await expectQueryFromRoot(
    {
      viewer: account1.viewer,
      schema: schema,
      root: "custom_todos",
      args: {
        first: 2,
        after: lastCursor,
        completed_date: start,
        completed: true,
      },
    },
    ["rawCount", 3],
    ["pageInfo.hasNextPage", false],
  );
});
