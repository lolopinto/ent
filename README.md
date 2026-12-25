# README

See [ent starter](https://github.com/lolopinto/ent-starter) and start by clicking the "Use this template" button to generate a new repo with the right base

See [docs](https://ent.dev).

## Running with Bun

Set the runtime and PostgreSQL driver in the same file used by `tsent`.

```ts
// src/ent.config.ts
import { defineConfig } from "@snowtop/ent/config";

export default defineConfig({
  runtime: "bun",
  postgresDriver: "pg",
});
```

Import the config at application startup, before the first database query.

```ts
// src/setup.ts
import { loadConfig } from "@snowtop/ent";
import config from "./ent.config";

loadConfig(config);
```

Use `pg` on Node or Bun for PostGIS, pgvector and other packages registering
pg type parsers. Select `postgresDriver: "bun"` on Bun to use native SQL. For
native SQL use the server-side `statement_timeout` in milliseconds. The pg
client-side `query_timeout` and custom pg parsers are unsupported.

The defaults are Node and `pg`. Run `tsent codegen` after changing targets to
refresh generated GraphQL modules. Start the application with Bun separately.

`ENT_RUNTIME` and `ENT_POSTGRES_DRIVER` override project defaults. Explicit
connection options passed to `loadConfig({...})` win over the environment.
See [configuration](docs/docs/advanced-topics/configuration.md#runtime) for
existing `ent.yml` projects and database setup.

## Generated entity reads

Run `tsent codegen --write-all` when upgrading. Creation privacy runs before
triggers and database defaults. Check for missing values on the preview from
`getPossibleUnsafeEntForPrivacy()`. If you override a generated constructor,
forward the optional third argument (`EntReadMode`) to `super`.

Loaded entities require the fields declared by their schema, including nested
JSON keys. Backfill older documents or mark an optional key `nullable: true`
before regenerating. Use `DateListType({ nullableContents: true })` for a list
with nullable dates. Its TypeScript type is `(string | null)[]` and its GraphQL
type is `[Date]!`. Set `nullable: true` separately if the list itself can be null.

## Releases

v0.2.0 is currently in beta. Changelogs:

* [Snowtop](https://github.com/lolopinto/ent/blob/main/CHANGELOG.md)

* [Docker](https://github.com/lolopinto/ent/blob/main/docker_CHANGELOG.md)
