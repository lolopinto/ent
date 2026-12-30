import assert from "node:assert/strict";
import { graphql, printSchema } from "graphql";
import { DB } from "@snowtop/ent";
import Database, { Dialect } from "@snowtop/ent/core/db";
import { User } from "src/ent/index";
import { User as CompiledUser } from "./ent/user.js";
import schema from "#src/graphql/generated/schema";

async function main() {
  assert.equal(Reflect.get(globalThis, "matrixAugmentLoaded"), true);
  assert.equal(Database, DB);
  assert.ok(Object.values(Dialect).includes(Database.getDialect()));
  assert.equal(typeof User, "function");
  assert.equal(User, CompiledUser);
  const result = await graphql({ schema, source: "{ decoratedRuntimeReady exampleSlug }" });
  assert.ifError(result.errors?.[0]);
  assert.equal(result.data?.decoratedRuntimeReady, true);
  assert.equal(result.data?.exampleSlug, "matrix");
  console.log(printSchema(schema));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
