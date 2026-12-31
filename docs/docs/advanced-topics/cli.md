---
sidebar_position: 3
sidebar_label: "CLI"
---

# CLI

`tsent` is the name of the CLI that's used to interact with the schema.

It's used when run via Docker or when [run locally](/docs/advanced-topics/running-locally).

Here are the current supported commands:

## migrate imports

Run this command from the application root after upgrading both `tsent` and
`@snowtop/ent`. Start with a clean working tree so you can review the edits.

```shell
tsent migrate imports --dry-run
tsent migrate imports
```

The preview lists files without writing them. The second command updates
TypeScript files in `src/` and the root `ent.config.ts`. It reads source
without executing application code, running codegen or connecting to a database.
The launcher honors `ENT_RUNTIME` and `ent.yml`. With neither set, it uses
Node if available and falls back to Bun on Bun-only installations.

- Migration resolves `src/...` imports using the project's TypeScript settings.
  With package imports enabled (for example, `NodeNext`), a handwritten import
  of `src/ent/user` becomes `#src/ent/user`. Older resolution modes such as
  `node` get relative `.js` imports automatically.
- When needed, the command adds the `#src/*` mapping to `package.json`
  using the project's `rootDir` and `outDir`. If TypeScript
  infers the source root, migration follows transitive imports and records
  that root explicitly. For example, importing a root-level `ent.config.ts`
  from `src/` can put compiled files under `dist/src/`.
- Relative imports and existing generated files use explicit JavaScript
  filenames. Directory imports name the barrel, for example `./ent/index.js`.
  Type-only references to declaration files also use relative paths, such
  as `import type { Options } from "./types.js"` for `types.d.ts`.
  The command also removes trailing slashes from Ent package imports.
- Standard `ent-custom-compiler` invocations in npm scripts become `tsc`.
  The command warns about other TypeScript path aliases such as `@app/*`
  or `#lib/*` without a corresponding package import.
  Since `tsc` leaves those imports in JavaScript, convert them or configure
  runtime resolution. Review custom wrappers, compiler flags, Dockerfiles
  and test runner mappings separately.

Use `tsent migrate imports --relative` to convert bare `src/...` imports to
relative paths throughout the project without adding aliases. Both modes
preserve the existing module type. The command checks for unresolved `src/...`
imports and conflicting mappings before writing any files. Exact or more
specific `package.json` imports can override a proposed alias. Even broad
TypeScript paths such as `"#*": ["./*"]` can redirect Bun to source files
while the app is running compiled JavaScript. If the command reports a
conflict, review the mapping or use `--relative`.
Computed module names and unrelated string literals stay unchanged.

Review the diff, run `tsent codegen`, then compile and test the app. See
[ES modules and CommonJS](/docs/advanced-topics/configuration#es-modules-and-commonjs)
for the Jest mapping and instructions for switching to ESM.

## codegen

`codegen` is the mostly commonly used command. It reads the schema, validates it and does the following changes:

- updates the database if there's been any changes
- generates the code for the Ent and GraphQL layer

Generated TypeScript is formatted with Biome as part of codegen unless `--force_prettier` is passed. If the project root contains `biome.json` or `biome.jsonc`, that config is used directly. Otherwise, ent falls back to its bundled Biome config.

You can filter to only run one "step" if you don't want to run all steps.

Currently, there are 3 steps:

- `db`: only updates the database schema
- `codegen`: only updates the generated Ent layer
- `graphql`: only updates the GraphQL layer.

You should probably always run all steps but if you need to filter, the option is there.

Run as follows:

```shell
tsent codegen
```

or via docker:

```shell
npm run codegen # (via) ent-starter OR
docker-compose -f docker-compose.dev.yml run --rm app tsent codegen
```

To run just one step:

```shell
tsent codegen --step graphql
```

Other flags:

### write-all

To speed up codegen, we don't always generate all the files anytime codegen is run. We try and detect changes between current and last codegen run and only touch files based on what has changed. It's possible there are bugs and we need to generate everything, this allows one to do that.

### disable_custom_graphql

To disable custom graphql during codegen. Used when we need to rebuild everything and minimize parsing code. Can be used when there's conflicts and you want to regenerate the generated code first

### disable_prompts

Disables prompts which asks the developer interactive questions. Use with care.

### force_prettier

Uses Prettier instead of Biome for generated TypeScript. Prettier must be available on `PATH`.

## upgrade

`upgrade` is used to update the database. Most commonly used after pulling from `main` or [when deploying](/docs/advanced-topics/deploying) to upgrade the database in case there have been any changes.

Run as follows:

```shell
tsent upgrade
```

or via docker:

```shell
npm run upgrade # (via) ent-starter OR
docker-compose -f docker-compose.dev.yml run --rm app tsent upgrade
```

To upgrade to a specific revision, possibly after [downgrading](#downgrade):

```shell
tsent upgrade {rev}
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent upgrade {rev}
```

## downgrade

`downgrade` is used to downgrade the database. Used to revert back to a previous database revision.

### downgrade 1 revision

```shell:
tsent downgrade -- -1
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent downgrade -- -1
```

### downgrade 2 revisions

```shell:
tsent downgrade -- -2
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent downgrade -- -2
```

### downgrade to a specific revision

```shell
tsent downgrade {rev}
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent downgrade {rev}
```

### downgrade and keep schema files

PostgreSQL dev schemas always retain revision files on downgrade. A project
with [shared revisions](configuration.md#database-wide-revisions)
also retains them in the canonical database. Elsewhere, use `--keep_schema_files`
to roll back the database without deleting the corresponding files.

If you want to switch from one branch to another and want to change database back to a common ancestor:

```shell
tsent downgrade --keep_schema_files -- -1
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent downgrade --keep_schema_files -- -1
```

### downgrade one revision in a branch

This example concerns branches in Alembic's revision graph. They can arise when developers independently add migrations from a common ancestor.

For example, git branch `main` is at `rev1`.

Developer A makes a change in a feature branch with rev `rev2a` e.g. adding a nullable column `foo` to table `users`.

Developer B makes a change in a feature branch with rev `rev2b` e.g. adding a nullable column `bar` to table `users`.

Both are committed to main.

Main now has 2 heads: `rev2a` and `rev2b`.

If you want to downgrade for any reason, the basic downgrade doesn't work. You'll have to be more specific and can do so as follows:

```shell
tsent downgrade rev2a@rev1
```

or via docker:

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent downgrade rev2a@rev1
```

## fix-edges

Fixes the [edges](/docs/ent-schema/edges#assoc-edge-config-table) in the database if corrupted for some reason. It basically goes through the schema and tries to reinsert all edges. If already in the database, does nothing.

## alembic

Runs [alembic commands](https://alembic.sqlalchemy.org/en/latest/api/commands.html).

For example, to show the current database revision:

```shell
tsent alembic current
```

or to show the database history:

```shell
tsent alembic history
tsent alembic history --verbose
tsent alembic history --verbose --last 4
tsent alembic history --verbose --rev_range rev1:current
```

Current supported commands:

- upgrade
- downgrade
- history
- current
- heads
- branches
- show
- stamp

## prune_schemas

Prunes stale dev branch schemas in postgres based on `public.ent_dev_schema_registry.last_used_at`.
The command exits with an error when `NODE_ENV=production`.

`--dry-run` is enabled by default, so the command will print the schemas that would be deleted without
dropping them. Use `--force` to actually delete schemas.

`prune_schemas` connects without applying runtime dev-schema setup first, so `--dry-run` stays
non-destructive even if `devSchema.prune` is enabled in `ent.yml`.

Examples:

```shell
tsent prune_schemas
tsent prune_schemas --days 14
tsent prune_schemas --force
tsent prune_schemas --prefix ent_dev --force
```

## delete_schema

Deletes one schema and **drops its database table and all its data**.
Ent shows the database, the PostgreSQL schema when applicable, and the tables
it will drop, including association tables that lose their last owner. It asks
for confirmation once and checks the plan again before applying it.

Before deletion, remove references from other schemas, including global and
nested edges. Move any shared exports out of the file being deleted. For
example, put reusable patterns in `src/schema/patterns/`. Review your changes
and run `tsent codegen` to apply them first.

Deletion requires a current `.ent/schema.json`, a matching database at the
project's migration heads, and an `auto_schema` build with staged deletion.
The command stops if there are pending migrations. It never upgrades them
on your behalf. On PostgreSQL, the affected tables and migration history
must resolve to the same schema. Ent checks again on the connection that
runs the migration and limits its search path to that schema.

Ent rehearses the deletion in a temporary copy of the project. It regenerates
Ent and GraphQL, removes stale outputs, loads the surviving schemas with the
configured runtime, and runs the project's `node_modules/.bin/tsc` with
`--noEmit`. Install dependencies and make sure `tsconfig.json` checks the
application, generated files and schemas directly. A root config containing
only project references cannot validate deletion.
When using `generateRootResolvers`, keep at least one root
query, such as a custom query, if deleting the last visible entity.

The copy shares installed dependencies and skips build output in `dist`.
Source symlinks and projects that cannot resolve their dependencies from the
copy can prevent validation. Review any runtime-only paths that codegen and
the compiler cannot exercise. Avoid editing project files until the command
finishes. `--disable_prompts` skips only confirmation.

Before applying the migration, Ent creates `src/schema/versions` if needed
and checks that it can write there. It generates the revision under
`src/schema/.ent/delete-*` and moves it into `versions` only after the
database commits. This keeps unapplied drops out of the next codegen run.
If you started from standalone SQL without migration history, keep that
original snapshot as the baseline for replaying subsequent migrations.

After migration, Ent saves the schema source and obsolete editable files as
unique `.bak` files beside their originals. These include customized actions,
inverse queries, mixins and pattern queries that lost their last owner. Ent
prints the backup paths, installs the validated outputs and updates the
schema snapshot last. **Backups preserve code only. They cannot restore rows.**

If deletion stops during migration, check the target database's
`alembic_version` before running codegen or retrying. **Never copy an
unapplied revision into `versions`.**

If the database committed, **do not retry deletion**. Before running codegen,
check both the migration history and the project files.

1. If the recorded revision is missing from `versions`, fix the destination
   and move only the matching `.py` file from `src/schema/.ent/delete-*` into
   `src/schema/versions`. Ent still saves backups and installs the validated
   files when the move fails. If the CLI confirms both succeeded, no manual
   source changes are needed.
2. If file updates also failed or the command was interrupted, first save a
   copy of the live project, including customized queries, actions and any
   `.bak` files. Codegen can delete obsolete files. Recover the source and
   generated files from the validated copy shown in the error, if available.
   Keep the original project's migration history. Run codegen and check
   compilation before removing the temporary copy.

If SQL snapshot export failed or was skipped, regenerate the SQL directly
with `auto_schema --all_sql`. Supply the project's schema directory, SQLAlchemy
engine URL, empty comparison database and output file. Include `--db_schema`
for a PostgreSQL dev schema. A normal codegen run can skip this export even
with `--write-all`.

```shell
tsent delete_schema Holiday
```

or via docker

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent delete_schema Holiday
```

## squash

Run this command against a disposable copy of the canonical database with dev
schemas disabled. A dev schema only sees branch-local changes and cannot
safely rebuild a shared history. Projects with `sharedRevisions` in `ent.config.ts` need a
reviewed replacement history and updated revision IDs.

`tsent squash N` downgrades the last N revisions and generates a replacement.
Ent preserves managed extension creation from those revisions and leaves
earlier installations with their original revision. Use literal declarations
for structured `op.create_db_extension` calls. When a partial squash encounters
a dynamic declaration it cannot classify, it stops before rollback. Review
handwritten SQL and Python separately.

`tsent squash all` builds a new baseline from the declared schema. It includes
Ent-managed extension creation even when the comparison database already has
the extension. Provision external extensions separately. Before adopting any
squash, replay the replacement history on a fresh database.

Consider these workflows for example when iterating:

- add nullable column `foo_id` and run `codegen`
- add nullable column `bar_id` and run `codegen`
- add nullable column `status` and run `codegen`
- decide you don't actually need `bar_id` and run `codegen`

now you have 4 changes when it'd be more ideal to just have 1 change:

you can run

```shell
tsent squash 4
```

or via docker

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent squash 4
```

which will take the last 4 changes and combine them into one migration file

Another common reason for squash is getting feedback during code review about changes in the schema and you want to commit a simple final version instead of N changes.

## detect_dangling

Detects any dangling schema files. We try and delete unused generated files but may miss some. This goes through the codegen process and detects files which were generated and flags those which weren't changed.

```shell
tsent detect_dangling
```

or via docker

```shell
docker-compose -f docker-compose.dev.yml run --rm app tsent detect_dangling
```

It takes a flag `--delete` to indicate if we should delete any detected files.
