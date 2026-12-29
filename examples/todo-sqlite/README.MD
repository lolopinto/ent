# README

Simple TODO app using SQLite.

Extra methods gotten from the [relay example](https://github.com/relayjs/relay-examples/blob/master/todo/data/schema.graphql).

With the repository's Go, Python and TypeScript dependencies installed,
run the local CLI from this directory. The codegen tsconfig maps the schema
and CLI to the same Ent instance for global field types and decorators.

```shell
npm run codegen
npm run compile
```

## Docker migrations

Build the backend image without database credentials. Run `tsent upgrade` once as a
release job using the built image with `DB_CONNECTION_STRING` supplied at runtime.
Start the app with the same database configuration after the migration succeeds.
Mount the same persistent SQLite volume for the migration and application containers.
