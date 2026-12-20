# README

See [ent starter](https://github.com/lolopinto/ent-starter) and start by clicking the "Use this template" button to generate a new repo with the right base

See [docs](https://ent.dev).

## Running with Bun

Set the launcher and PostgreSQL driver independently in `ent.yml` and call
`loadConfig()` at application startup.

```yaml
runtime: bun
postgresDriver: pg
```

Use `pg` on Node or Bun for PostGIS, pgvector and other packages registering
pg type parsers. Select `postgresDriver: bun` on Bun to use native SQL. For
native SQL use the server-side `statement_timeout` in milliseconds. The pg
client-side `query_timeout` and custom pg parsers are unsupported.

`ENT_RUNTIME` and `ENT_POSTGRES_DRIVER` override YAML during generation and
application config loading. Both validate the YAML target first. Loading
logging settings alone leaves an existing pool and its dev schema intact.
Explicit options passed to `loadConfig({...})`
win over the environment. Defaults are Node and pg. Run codegen after changing
targets to refresh generated GraphQL modules. The launcher setting does not
start your application. Run the application with the selected runtime.

## Releases

v0.2.0 is currently in beta. Changelogs:

* [Snowtop](https://github.com/lolopinto/ent/blob/main/CHANGELOG.md)

* [Docker](https://github.com/lolopinto/ent/blob/main/docker_CHANGELOG.md)
