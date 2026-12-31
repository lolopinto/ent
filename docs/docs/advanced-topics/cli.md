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

Use an `@snowtop/ent` build with schema import checks and an `auto_schema`
build with deletion previews. The command stops before deletion if either
check is unavailable. The database must already be at the current migration
heads. The command never upgrades pending migrations on your behalf.

Remove references from other schemas, including global and nested edges.
If another schema imports a pattern from the file you want to delete, move
the pattern into a shared module such as `src/schema/patterns/named.ts` and
update its imports. The check follows statically resolvable imports and
re-exports from the remaining schemas and `ent.config.ts`. Review paths
computed at runtime separately.

Review those edits and run `tsent codegen` to apply them first. Deletion stops
if the saved `.ent/schema.json` is missing or stale, the database differs from
the current schema, or another schema still depends on the target. This can
happen after pulling migrations, even after `tsent upgrade`. Review any pending
changes before running codegen to refresh the snapshot. Preview uses an
in-memory copy of the schema and leaves the source files in place. `--disable_prompts`
skips only the confirmation.

After migration, Ent saves the schema source and obsolete editable files as
unique `.bak` files beside their originals. This includes customized actions,
inverse queries, and mixins and pattern queries that lost their last owner.
Ent prints the backup paths, regenerates Ent and GraphQL, and removes obsolete
generated files. **The backups contain code only.** They cannot restore rows.

If regeneration fails after the migration, the command reports that the
database has changed and retains the previous schema snapshot. Check the
migration and backups before continuing. With surviving schemas, fix the
reported error, run `tsent codegen --write-all` and review `tsent detect_dangling`
for stale outputs before compiling.

If the SQL snapshot export fails, the database migration and source updates
have already succeeded. Do not retry deletion. Fix the reported export error
(for example, point `databaseToCompareTo` at an empty comparison database).
Run `tsent codegen --write-all` to refresh the SQL file. If you deleted the
last schema, codegen skips empty projects. Use `auto_schema --all_sql` with
the project's schema directory, engine, comparison database and output file.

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
