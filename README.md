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

### SQLite

Ent opens `sqlite:///app.db` with `bun:sqlite` on Bun and `better-sqlite3` on
Node. The empty path `sqlite:///` opens an in-memory database. The two
adapters enforce foreign keys, share synchronous transactions and enable WAL
for files.

### Fetch GraphQL

For a JSON POST endpoint on Bun, use the generated schema with the Fetch
handler. Initialize your database before accepting requests.

```ts
import { loadConfig } from "@snowtop/ent";
import { createGraphQLFetchHandler } from "@snowtop/ent/graphql";
import schema from "./src/graphql/generated/schema";

loadConfig();
const graphql = createGraphQLFetchHandler({ schema });
Bun.serve({
  fetch(request) {
    if (new URL(request.url).pathname === "/graphql") {
      return graphql(request);
    }
    return new Response(null, { status: 404 });
  },
});
```

The handler accepts a standard Request and returns a Response on both runtimes.
Requests start logged out. Supply `authenticate(context)` alongside `schema`
to return a viewer or null. Read credentials from `context.request` and
append cookies to `context.responseHeaders`. The context and cache are
created per request. Use `buildFetchContext` from `@snowtop/ent/auth` to
integrate with a different GraphQL transport.

The generated Express server remains available for Node request middleware,
Passport sessions and multipart uploads. A Fetch endpoint does not invoke
registered Node authentication handlers. Inline custom resolvers retain the
Node `RequestContext` type even without an explicit context argument. Use
the Node transport for resolvers that depend on Node request or response APIs.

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
