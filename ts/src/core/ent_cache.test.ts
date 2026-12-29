import { TestContext } from "../testutils/context/test_context";
import { Eq } from "./clause";
import DB, { QueryResult } from "./db";
import { loadRow, loadRows } from "./ent";

function setup() {
  const context = new TestContext();
  const options = {
    tableName: "items",
    fields: ["id"],
    clause: Eq("id", 1),
    context,
  };
  const query = jest.fn<Promise<QueryResult>, []>();
  const queryAll = jest.fn<Promise<QueryResult>, []>();
  jest.spyOn(DB, "getInstance").mockReturnValue({
    getPool: () => ({ query, queryAll }),
  } as unknown as DB);
  return { context, options, query, queryAll };
}

afterEach(() => {
  jest.restoreAllMocks();
});

test.each([
  "row",
  "list",
])("a late %s cannot overwrite a read after invalidation", async (kind) => {
  const { context, options, query, queryAll } = setup();
  const execute = kind === "row" ? query : queryAll;
  const read = () => (kind === "row" ? loadRow(options) : loadRows(options));
  let finish!: (res: QueryResult) => void;
  execute
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 1, data: "new" }] });
  const first = read();
  context.cache.clearCache();
  const fresh = await read();
  finish({ rowCount: 1, rows: [{ id: 1, data: "old" }] });
  expect(await first).not.toEqual(fresh);
  expect(await read()).toEqual(fresh);
  expect(execute).toHaveBeenCalledTimes(2);
});
