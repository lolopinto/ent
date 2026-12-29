import { buildSchema, graphql } from "graphql";
import DB from "../core/db";
import { getTransactionScope, withTransactionScope } from "../action";
import { setupPostgres } from "../testutils/db/temp_db";
import { useTransactionScopes } from "./transaction";

setupPostgres(() => []);

function makeSchema() {
  const schema = buildSchema(`
    type Query { ok: Boolean }
    type Mutation { save: Payload other: Boolean! }
    type Payload { committed: Boolean! }
  `);
  const fields = schema.getMutationType()!.getFields();
  fields.other.resolve = () => !getTransactionScope();
  fields.save.resolve = () => ({ committed: () => !getTransactionScope() });
  return { schema, fields };
}

test("only selected resolvers run inside a scope, before payload resolution", async () => {
  const { schema, fields } = makeSchema();
  const isolation: string[] = [];
  const save = fields.save.resolve!;
  fields.save.resolve = (...args) => {
    isolation.push(getTransactionScope()!.isolationLevel);
    return save(...args);
  };
  useTransactionScopes(schema, { save: { isolationLevel: "read committed" } });
  expect(
    await graphql({ schema, source: "mutation { save { committed } other }" }),
  ).toEqual({
    data: { save: { committed: true }, other: true },
  });
  expect(isolation).toEqual(["read committed"]);
});

test("a thrown resolver rolls back before GraphQL converts the error to data", async () => {
  const { schema, fields } = makeSchema();
  const pool = DB.getInstance().getPool();
  await pool.query("CREATE TABLE mutation_result (id int)");
  fields.save.resolve = async () => {
    await DB.getInstance()
      .getPool()
      .exec("INSERT INTO mutation_result VALUES (1)");
    throw new Error("rejected");
  };
  useTransactionScopes(schema, { save: {} });
  const result = await graphql({
    schema,
    source: "mutation { save { committed } }",
  });
  expect(result.errors?.[0].message).toBe("rejected");
  expect((await pool.query("SELECT * FROM mutation_result")).rows).toEqual([]);
});

test("bad configuration leaves all resolvers intact", () => {
  const { schema, fields } = makeSchema();
  const resolve = fields.save.resolve;
  expect(() => useTransactionScopes(schema, { save: {}, unknown: {} })).toThrow(
    "unknown",
  );
  expect(fields.save.resolve).toBe(resolve);
  useTransactionScopes(schema, { save: {} });
  expect(() => useTransactionScopes(schema, { save: {} })).toThrow(
    "already installed",
  );
});

test("a joined resolver leaves payload errors and commit to the operation owner", async () => {
  const { schema, fields } = makeSchema();
  const published = jest.fn();
  const fail = new Error("payload failed");
  const pool = DB.getInstance().getPool();
  await pool.query("CREATE TABLE joined_result (id int)");
  fields.save.resolve = async () => {
    const tx = getTransactionScope()!;
    tx.afterCommit("joined", published);
    await tx.exec("INSERT INTO joined_result VALUES (1)");
    return {
      committed: () => {
        throw fail;
      },
    };
  };
  useTransactionScopes(schema, { save: { join: true } });
  await expect(
    withTransactionScope(async () => {
      const result = await graphql({
        schema,
        source: "mutation { save { committed } }",
      });
      if (result.errors?.length) {
        throw result.errors[0].originalError;
      }
    }),
  ).rejects.toBe(fail);
  expect(published).not.toHaveBeenCalled();
  expect((await pool.query("SELECT * FROM joined_result")).rows).toEqual([]);
});
