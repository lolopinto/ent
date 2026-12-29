import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DB, setGlobalSchema } from "@snowtop/ent";
import Database from "@snowtop/ent/core/db";
import { GQLCapture } from "@snowtop/ent/graphql";
import * as action from "@snowtop/ent/action";

const require = createRequire(import.meta.url);

// Compare every named value on public entry points, including re-exports.
// The synthetic CJS namespace default is intentionally different.
for (const subpath of [
  "",
  "/action",
  "/auth",
  "/config",
  "/core/db",
  "/core/db.js",
  "/core/loaders",
  "/core/query",
  "/graphql",
  "/imports",
  "/schema",
  "/testutils/ent-graphql-tests",
  "/testutils/fake_data",
  "/action/transaction",
  "/graphql/graphql.js",
  "/graphql/upload",
]) {
  const specifier = "@snowtop/ent" + subpath;
  const esm = await import(specifier);
  const cjs = require(specifier);
  for (const name of Object.keys(cjs)) {
    if (name !== "default") {
      assert.equal(esm[name], cjs[name], specifier + " " + name);
    }
  }
}
assert.equal(Database, DB);
assert.equal(Database, require("@snowtop/ent/core/db").default);
assert.equal(Database, (await import("@snowtop/ent/core/db.js")).default);
GQLCapture.enable(true);
assert.equal(
  require("@snowtop/ent/graphql/graphql").GQLCapture.isEnabled(),
  true,
);
const schema = { fields: {} };
setGlobalSchema(schema);
assert.equal(
  require("@snowtop/ent/core/global_schema").__getGlobalSchema(),
  schema,
);

// A mixed dependency graph must join the very same transaction in either direction.
delete process.env.DB_CONNECTION_STRING;
DB.initDB({ connectionString: "sqlite:///:memory:" });
try {
  const legacy = require("@snowtop/ent/action");
  for (const [outer, inner] of [
    [action, legacy],
    [legacy, action],
  ]) {
    await outer.withTransactionScope(async (tx) => {
      assert.equal(inner.getTransactionScope(), tx);
      await inner.withTransactionScope(
        async (joined) => {
          assert.equal(joined, tx);
        },
        { join: true },
      );
    });
    assert.equal(inner.getTransactionScope(), undefined);
  }
} finally {
  await DB.getInstance().endPool();
}
