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
  postgresDriver: "bun",
});
```

Import the config at application startup, before the first database query.

```ts
// src/setup.ts
import { loadConfig } from "@snowtop/ent";
import config from "./ent.config";

loadConfig(config);
```

PostGIS and pgvector work with native SQL on Bun 1.4.4 or later and with
`postgresDriver: "pg"` on either runtime. Import the extension package before
opening the pool. Native SQL uses PostgreSQL's `statement_timeout` in
milliseconds. Use `pg` for its client-side `query_timeout` or custom
`PoolConfig.types` parsers.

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
handler. Import the setup module above before the generated schema.

```ts
import "./src/setup";
import { createGraphQLFetchHandler } from "@snowtop/ent/graphql";
import schema from "./src/graphql/generated/schema";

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

To enable [streaming file uploads](docs/docs/custom-graphql/file-uploads.md),
pass `uploads: {}` alongside `schema`. Multipart clients must send
`GraphQL-Require-Preflight: true`. JSON requests need no changes.

The generated Express server remains available for Node request middleware,
Passport sessions and multipart uploads. A Fetch endpoint does not invoke
registered Node authentication handlers.

Generated resolvers and field maps use `Context<TViewer>` on both transports.
Keep `gqlContextType()` to receive the context in a custom method. Update
viewer-only helpers and the write-once `src/graphql/resolvers/node_query_type.ts`
to accept `Context`. Use `isRequestContext(context)`
from `@snowtop/ent` before accessing Node HTTP APIs. See the
[resolver migration guide](docs/docs/custom-graphql/gql-context.md).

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

The stable npm release is `@snowtop/ent@0.2.17`. To try the first 0.3 alpha,
install `@snowtop/ent@0.3.0-alpha.1` and use `0.2.0-alpha.1` for any
`@snowtop/ent-*` packages in your application. Pin the versions together.

Use `tsent@v0.4.0-alpha.1` with `auto_schema==0.0.45`, or the
`ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-dev` image.
Read the [upgrade guide](docs/docs/advanced-topics/configuration.md#upgrading)
before running `tsent migrate imports --dry-run` and regenerating.

For the optional test helpers, install `pluralize` and `jest-date-mock` to
use `@snowtop/ent/testutils/fake_data`. The
`@snowtop/ent/testutils/ent-graphql-tests` entry point requires `express`,
`graphql-helix` and `supertest`. You can also install the standalone
`@snowtop/ent-graphql-tests` package, which includes these dependencies.

* [Snowtop](https://github.com/lolopinto/ent/blob/main/CHANGELOG.md)

* [Docker](https://github.com/lolopinto/ent/blob/main/docker_CHANGELOG.md)
