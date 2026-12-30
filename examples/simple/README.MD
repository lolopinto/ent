# README

To speed up docker commands, we use [docker-sync](https://docker-sync.readthedocs.io/en/latest/index.html).

Prerequisites:

Follow [installation](https://docker-sync.readthedocs.io/en/latest/getting-started/installation.html) steps. I only needed to do:

```shell
gem install docker-sync
```

And then run `docker-sync start` prior to running any docker commands and `docker-sync stop` afterwards.

This has only been tested on mac OSX. We currently use the default [sync strategy](https://docker-sync.readthedocs.io/en/latest/advanced/sync-strategies.html).

TODO: Need to apparently run `docker-sync stop` and `docker-sync start` periodically. If you see any errors that indicate missing files but local development is working, here's a possible reason.

## Bun mode

This example is Bun-first for codegen, runtime, and tests:

- `runtime: bun`
- `postgresDriver: bun`

- `npm run codegen` uses the local Bun-backed generator. It applies pending migrations to the configured development database before reading edge IDs, so an empty database uses the same IDs as the SQL test fixture.
- `npm test` runs the example test suite with `bun test`
- `npm run runtime:smoke` runs a Bun runtime smoke test against a temporary database using Bun's native Postgres driver
- `npm run start-fast` starts the GraphQL server locally through `bun`

Before the first `npm start`, install dependencies from `examples/simple`.
The startup script builds both Ent and its GraphQL test helpers.

```shell
npm install --prefix ../../ts
npm install --prefix ../../ts/packages/ent-graphql-tests
npm install
```

`npm start` syncs the local Ent packages into the example and starts the
development container with Docker Compose. Bun uses the `development` import
condition to load TypeScript directly, so the app does not need a `dist/` build.

For a production image, build the local Ent package and pass it to Docker
from `examples/simple`. The example uses APIs added since the pinned release.

```shell
npm --prefix ../../ts run prepare-code
docker build --build-context ent-dist=../../ts/dist .
```

## Authentication

Use `userAuthJWT` to sign in with an email address and password. It replaces
the cookie-based `userAuth` and the duplicate `userAuthJWT2` mutation.

```graphql
mutation Login($input: UserAuthJWTInput!) {
  userAuthJWT(input: $input) {
    viewerID
    token
  }
}
```

Send the returned token as `Authorization: Bearer <token>` on each GraphQL
request. Tokens expire after one hour.

In production, serve the app over HTTPS and set `JWT_SECRET` at runtime to a
cryptographically random value of at least 32 bytes. Use the same key across
replicas. Local development and tests generate a fresh key at startup when
`JWT_SECRET` is unset, so restarting the server invalidates those tokens.
