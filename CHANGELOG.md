# CHANGELOG

All notable changes to npm version @snowtop/ent will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Changelog for the docker image are [here](/docker_CHANGELOG.md).

## [Unreleased]

### Added

- Run `tsent migrate imports --dry-run` to preview import and build script changes. Migration respects existing TypeScript mappings, checks for conflicts, and uses native `#src/...` imports where supported. Older resolution modes and `--relative` use relative `.js` paths. Run without `--dry-run` to apply the changes (#2113).
- ESM and CommonJS consumers share a single Ent runtime. Handwritten code can use `#src/...` imports through a `package.json` imports map with source and compiled targets (#2113).
- PostgreSQL and SQLite applications can use `withTransactionScope` to include reads, action preparation and writes in one transaction, opt into whole-callback retries, and check the final state with `validateBeforeCommit`. Helpers can join a compatible scope, keep per-attempt and per-read data, and register keyed after-commit callbacks. Use `withReadSnapshot` for consistent read-only views. Set `transactionScope: "serializable"` on a schema action to require a scope and open or join it automatically in the generated GraphQL mutation. This option is incompatible with `__canFailBETA: true` (#2109).
- Enable streaming multipart uploads on Node and Bun with `createGraphQLFetchHandler({ schema, uploads: {} })`. Resolvers can use `file.stream()` for a Web stream or `file.createReadStream()` for a Node stream (#2088).
- Native Bun SQL now decodes registered PostgreSQL extension types, including PostGIS and pgvector, on Bun 1.4.4 or later. Both drivers preserve nested extension arrays and honor type-specific separators (#2083).
- Fetch applications can use `buildFetchContext` and `createGraphQLFetchHandler` for GraphQL JSON requests. Bun now opens SQLite databases with `bun:sqlite` and enforces foreign keys like Node (#2070).
- Scalar lists can declare `nullableContents: true` independently of column nullability in TypeScript and GraphQL (#2068).
- Share `runtime` and `postgresDriver` between `tsent` and your application in `ent.config.ts`. Pass the result of `defineConfig` to `loadConfig` at startup (#2068).
- Use `query.ExtensionEq` and `query.ExtensionNotEq` for explicit comparisons on PostgreSQL extension columns outside the search path (#2066).
- Share PostgreSQL extension declarations between codegen and the runtime with `ent.config.ts`. Pass the imported config to `loadConfig` before opening a database connection or building queries (#2066).
- PostgreSQL projects can declare `sharedRevisions` in `ent.config.ts`. Codegen records them in `schema.py` for standalone migrations. Branches verify the owner’s history and optional shared tables and columns before skipping those revisions in both directions (#2066).

### Changed

- Limit the peer dependencies of `@snowtop/ent` to `graphql` and optional `better-sqlite3` (#2133).
- Install `@snowtop/ent@0.3.0-alpha.1` with the `@snowtop/ent-*` packages at `0.2.0-alpha.1` and `tsent` v0.4.0-alpha.1. The npm packages are available on the `alpha` tag (#2132).
- Release `auto_schema` 0.0.45. PostgreSQL dev schemas verify shared revisions and extensions before replay and keep migration history isolated. Provision extensions at database scope before upgrading a branch (#2129).
- Ent and the backend examples use TypeScript 7.1.2. Ent requires Node 20.19+ on the 20.x line or Node 22.12 and later. The `@snowtop/ent/imports` entry point now provides `parseCustomImportsAsync` for Node and Bun. The synchronous `parseCustomImports` requires Node (#2115, #2116).
- Upgrade `tsent` and `@snowtop/ent` together. Codegen always emits relative `.js` imports and uses `tsx` on Node. Replace `ent-custom-compiler` with `tsc`, migrate handwritten `src/...` imports and remove trailing slashes from Ent package imports such as `@snowtop/ent/schema/` (#2113).
- Single-edge and unique-edge lookups now batch compatible requests in a shared context, and ID2 queries honor `withoutTransformations()` (#2092).
- Edge queries use less memory when they only have source IDs or need no pagination details (#2103).
- Reading SQLite timestamps in the UTC format written by Ent now allocates less memory (#2105).
- A shared context now reuses pending row and list queries, remembers missing rows until invalidation or eviction, and batches custom edge counts. The optional `source` field on `onQueryCacheHit` distinguishes pending queries from completed results (#2091).
- Direct and batched queries now use less memory when preparing to cache the entities they return (#2098).
- Requests that create many DataLoaders now retain less memory for cache hit metrics (#2107).
- Reading entities with field privacy checks uses less memory when all fields are visible (#2102).
- Write-only requests use less memory because `ContextCache` allocates storage on demand. Its `loaders`, `loaderWithLoadMany`, and `discardedLoaders` properties remain writable but no longer appear in `Object.keys(cache)` (#2093).
- Bounded DataLoader caches use less memory when query logging is off (#2108).
- Actions that only change scalar fields use less memory, especially when saving many entities in a transaction (#2094).
- Regenerated action builders use less memory when hooks never call `storeData()`. Run `tsent codegen --write-all` to update existing builders (#2104).
- The `pg` driver now allocates less memory when reading PostgreSQL `timestamp without time zone` values as UTC (#2106).
- **Breaking for file uploads** — Import the scalar and Express middleware from `@snowtop/ent/graphql/upload` and remove `graphql-upload`. Multipart clients must send `GraphQL-Require-Preflight: true`. Both transports enforce finite limits and reject batches, file deduplication and repeated upload variables. See the [file upload guide](docs/docs/custom-graphql/file-uploads.md) (#2088).
- **Breaking for custom PostgreSQL extension parsers** — Ent now calls the scalar parser only for non-null elements of extension arrays, including nested arrays. Handle SQL `NULL` as `null` in the returned array and move any fallback logic out of the parser (#2083).
- **Breaking for direct imports of `initializeExtensions`** — `initializeExtensions(pool, extensions)` now returns a map of parsers keyed by PostgreSQL type OID. Remove the driver argument and install the returned parsers on your pool, or use `registerExtensionRuntime` before Ent opens its pool (#2083).
- **Breaking for SQLite test helpers and custom adapters** — `TempDB.getSqliteClient()` now exposes the shared `SqliteDatabase` interface. Replace `better-sqlite3`-specific calls with shared methods such as `exec` and `prepare`. Custom adapters must supply the database `name` and each statement’s `reader` flag (#2070).
- **Breaking for raw SQLite queries** — `query()` and `querySync()` now return the first row for reads without parameters. Writes without `RETURNING` return `rows: []` and the affected `rowCount`. Use `RETURNING` to retrieve an inserted ID (#2070).
- **Breaking TypeScript change for GraphQL resolvers** — Generated resolvers and field maps now use `Context<TViewer>`, including inline code and methods with `gqlContextType()`. Run `tsent codegen --write-all`, update viewer-only helpers and the write-once `src/graphql/resolvers/node_query_type.ts`, and use `isRequestContext(context)` from `@snowtop/ent` before accessing Node HTTP APIs. The client-facing GraphQL schema is unchanged. See the [migration guide](docs/docs/custom-graphql/gql-context.md) (#2070, #2087).
- **Breaking for nested timestamps** — After `tsent codegen --write-all`, nested `TimestampType()` and `TimestamptzType()` values are JavaScript `Date` objects on Node and Bun. The TypeScript type was already `Date`. Call `.toISOString()` where you relied on strings. JSON storage and GraphQL responses still use ISO strings (#2068).
- **Breaking for historical JSON and partial rows** — Regenerated entities throw on load if a required field is missing or null, including keys in nested JSON. Backfill existing records or mark optional fields `nullable: true` before regenerating (#2068).
- **Breaking for lists with null elements** — Writes and regenerated reads reject null elements by default. Remove them or set `nullableContents: true` on supported lists. `nullable: true` only allows the list itself to be null (#2068).
- **Breaking for creation privacy** — `getPossibleUnsafeEntForPrivacy()` now resolves to `PrivacyEnt<TEnt>`. Guard fields that triggers or database defaults supply later. Custom entity constructors must forward the optional `EntReadMode` argument to `super(viewer, data, mode)` (#2068).
- **Breaking for generated struct converters used as callbacks** — The new optional second argument is an `EntReadMode`. TypeScript rejects `rows.map(convertFoo)` because `map` passes a numeric index. Use `rows.map(row => convertFoo(row))` (#2068).
- **Breaking for date and enum lists** — Regenerated SQLite `DateListType()` fields return arrays of ISO date strings, so remove manual `JSON.parse` calls. `convertDBDateList`, `convertNullableDBDateList` and generated enum list converters for serialized input now preserve null elements. Handle `null` in their return types (#2068).
- **Breaking for GraphQL calendar dates** — The `Date` scalar now uses UTC for JavaScript `Date` values. This can change the day in non-UTC time zones. Pass a `YYYY-MM-DD` string to preserve a specific calendar day (#2068).
- **Breaking for YAML configuration** — `ENT_RUNTIME` and `ENT_POSTGRES_DRIVER` now override `ent.yml` at application startup, matching codegen. Unset conflicting variables to keep the YAML settings. Explicit options passed to `loadConfig({...})` still take precedence (#2068).
- **Breaking for native Bun SQL configuration** — Nonzero `query_timeout` and custom `pg` type parsers in `PoolConfig.types` now cause startup to fail. Use `statement_timeout` in milliseconds for a server-side limit or select `postgresDriver: pg` for client timeouts and custom parsers (#2068).
- **Breaking for applications sharing `pg`** — Ent now registers date, timestamp and extension parsers on its own pools. Configure any other pools that relied on Ent changing the global `pg.types` registry (#2068).
- PostgreSQL field conversions work with either driver. `getSQLState` reads driver errors and transaction cleanup preserves the original failure. Await `client.release()` when managing clients directly because it can now return a promise (#2068).
- **Breaking only for earlier native Bun SQL writes** — Node + `pg` and Bun + `pg` were unaffected. Switching from either to the fixed native driver requires no JSON or JSONB migration. `pg` is the default on both runtimes. This bug only affected applications that explicitly enabled native Bun SQL (`postgresDriver: bun` or `ENT_POSTGRES_DRIVER=bun`). Earlier native writes may have stored documents as JSON strings, so a JSONB upsert can insert a second row. Use `jsonb_typeof` or `json_typeof` to find unexpected strings, check for duplicates and backfill only confirmed double-encoded values (#2067).
- **Breaking for Bun SQL timeouts** — Native pools now honor configured connection, idle and lifetime limits. PostgreSQL also enforces statement, lock and idle-in-transaction timeouts set in pool options. Review previously ignored limits before upgrading. Explicit URL session settings take precedence (#2067).
- **Breaking for PostgreSQL dev schema connections** — Ent now rejects a connection when the configured dev schema exists but is not the current schema. Check `current_schema()` and the application role’s `USAGE` privilege on the schema (#2067).
- **Breaking for PostgreSQL extensions** — move `GlobalSchema.dbExtensions` to `extensions` in `ent.config.ts` and remove `runtimeSchemas`. Set `installSchema` for generated types and operator classes. Existing equality and membership filters can stay unchanged when the same operators remain visible on `search_path`, as with extensions in `public` on the default path. PostGIS and pgvector query helpers now require a configured or explicit schema, including for `public`. Upgrade runtime, companion packages and migration tools together. Regenerate with `tsent codegen --write-all` and review the diff. See the [upgrade guide](docs/docs/advanced-topics/configuration.md#upgrading-existing-postgresql-projects) (#2066).
- **Breaking for dev schemas** — provision shared extensions at database scope. Branch migrations validate installations and ignore `includePublic`. Branch downgrades retain revision files. Reserve `public` for database setup and disable dev schemas for squash, revision editing and offline migration ranges (#2066).
- The Passport test session initializer now rejects production use (#2064).
- Release `tsent` v0.3.12 and `auto_schema` 0.0.44 for format 2 PostgreSQL snapshots. Existing snapshots can refresh without an application migration (#2063).
- PostgreSQL `schema.sql` now preserves installed versions unless explicitly pinned and uses the replay server's defaults and dependencies for unpinned installs. Pin the version when generating seed changes from an Ent-managed extension's tables (#2062).
- Release `@snowtop/ent` 0.2.17 with custom-query privacy fixes, safer JSON member handling, redacted diagnostics and patched file discovery dependencies (#2061).
- Release `tsent` v0.3.11 and `auto_schema` 0.0.43 together for PostgreSQL extension snapshots and migration TLS settings (#2061).
- `CustomClauseQuery` no longer extends `BaseEdgeQuery`; consumers relying on that inheritance or its protected state must migrate. Custom-clause subclasses now override `loadRawData(options)` instead of `loadRawData(infos, options)` (#2049).
- custom-query privacy uses only an explicit constructor source; GraphQL connection parents do not supply an authorization source (#2049).
- release `@snowtop/ent` 0.2.16 with the patched YAML parser and refreshed dependencies, and `@snowtop/ent-graphql-tests` 0.1.1 with patched Express; update examples and companion package pins to these releases (#2048).
- escape JSON member names in query helpers; interpret `$`-prefixed SQLite member names literally instead of as paths (#2053).
- Ent uses less memory to build SQL filters and process single-item query batches (#2096).
- release `auto_schema` 0.0.42 with Mako 1.4.3 to address template path traversal; update example images to Docker v0.3.14 (#2048).
- redact cache-hit keys and missing-row lookup values, retaining opaque lookup identifiers for diagnostics; metrics cache-hit keys are opaque process-local identities, while batch metrics provide stable structural loader names and optional process-local loader IDs. Dynamic clauses need an explicit instanceKey to correlate configurations across loader instances (#2054).
- Requests that load entities only by ID or only by filters now use less memory. SQLite writes and PostgreSQL conflict reloads also avoid creating unused loaders (#2095).
- **Breaking for TypeScript callers of loader-level `loadMany`** — [Loader batch results](docs/docs/loaders/loader.md#handling-batch-results) now include `Error` in the type of each entry. Check for errors before using the value. Generated methods such as `User.loadMany()` still return a map and propagate database errors (#2099).

### Fixed

- `tsent delete_schema` now removes the actual schema source, including `*_schema.ts`, and backs up obsolete editable files. It regenerates and typechecks the project in a temporary copy before dropping tables. Requires a current schema snapshot, applied migrations, a local TypeScript compiler and an updated `auto_schema` (#2118).
- Generated edit actions now preserve relative inputs like `{ balance: { subtract: 30 } }` so a retry applies the debit to the latest balance. Generated `fetchOnDemand` getters reject stale Ents inside transaction scopes so a rolled-back value cannot leak through a retained Ent. Run `tsent codegen --write-all` with the updated generator to refresh existing actions and Ents (#2109).
- `ObjectLoader.loadMany()` without a context now returns the matching row at every position where an ID repeats, even across batches (#2100).
- Filtered queries and counts now stay separate in a shared context, and late reads can no longer restore stale rows or edges after a write (#2090).
- Upserts preserve multiple conditional edges of the same type on insert and skip them on conflict, including edges added before calling `upsert_BETA` or `upsert_BETAX`. Validators and triggers can inspect and clear both regular and conditional inputs (#2097).
- Generated entity classes now cache schema fields in a separate statement so they pass Biome's `noAssignInExpressions` rule (#2089).
- Generated entities preserve omitted fields and explicit nulls during create privacy checks and nested JSON reads. Mixin fields honor each entity’s nullability and storage key overrides. Nullable nested structs and lists can be saved again (#2068).
- PostgreSQL actions preserve JSON and struct values on Bun SQL, including JSONB upserts. Cached lookups distinguish JSON documents and generated unique struct lookups honor field formatting. Connections honor explicit URL targets, dev schema isolation and session timeouts (#2067).

- Prevent GraphQL upload streams from returning empty or truncated files when a read overlaps the final write (#2073).
- Resolve generated dev-schema state within the application so nested backends use the same branch for runtime writes and edge IDs during codegen (#2066).
- Preserve PostgreSQL extension equality for primary key reads, edits, deletes, unique lookups and conflict reloads, including composite unique constraints and indexes. Ordered loads keep matches when the stored and requested IDs differ in case. Restore SQLAlchemy `CITEXT` and `HSTORE` columns in branch downgrades (#2066).
- Preserve Ent-managed extension provisioning in squashed PostgreSQL history. Reject partial or unknown canonical revision IDs before branch replay (#2066).
- Compare extension types using PostgreSQL's type identity and modifiers, including alternate spellings and vector dimensions. Validate extension declarations for derived and extra edge fields before generating SQL (#2066).
- Keep PostgreSQL migration history and unqualified DDL in the branch schema. Exclude Ent's registry from comparisons. Resolve structured extension types and index operator classes during online branch replay, including after a schema move (#2066).
- Check extension prerequisites in the correct application directory before generating a branch schema. Preserve SQL output files when a branch export is rejected (#2066).
- Preserve tenant connection settings on Node and Bun. Qualify PostGIS functions and pgvector casts and operators without changing the application's search path (#2066).
- Preserve GraphQL test selections whose field names overlap with JavaScript object properties (#2064).
- Update file discovery to use patched versions of `glob` and `minimatch`, and refresh the RSVP frontend and documentation dependencies to address security advisories (#2060).
- Prevent GraphQL test requests from reaching another local service on macOS. Pass the matching `server` or URL the first time you use a plain Supertest client. Reusing a client with a conflicting Express app, server or URL now fails before dispatch. For session cleanup, load `@snowtop/ent-graphql-tests/dist/setup` in Jest or call `cleanupGraphQLTestAgent` explicitly (#2065).
- Preserve Ent-managed PostgreSQL extensions and external seed baselines in `schema.sql`. Reject unverifiable dependencies and incompatible preinstalled extensions, and support the snapshot-format transition during incremental codegen. Keep CLI snapshot stdout replayable and return a nonzero status on failure (#2057).
- update example CSV parsers, the RSVP frontend, and documentation dependencies to patched releases; preserve CSV uploads with quoted fields and empty records (#2048).
- enforce custom-query privacy for rows and counts (#2049).
- update the YAML parser and compatible transitive dependencies to address security advisories (#2047).
- bind entity IDs as parameters in Go UPDATE statements (#2052).

### Planned removals in 0.3.0

Remove these methods from `CustomClauseQuery` in 0.3.0 (#2049). They remain
available until then. Migrate to the single-result methods without map-key
lookups:

| Method to remove | Replacement |
| --- | --- |
| `queryAllEdges()` | `queryEdges()` |
| `queryAllIDs()` | `queryIDs()` |
| `queryAllEnts()` | `queryEnts()` |
| `queryAllCount()` | `queryCount()` |
| `queryAllRawCount()` | `queryRawCount()` |
| `paginationInfo()` | `await queryPageInfo()` |

This removal is specific to `CustomClauseQuery`; `BaseEdgeQuery` continues to
support grouped queries.

## [0.2.15]

### Changed

- release `@snowtop/ent` 0.2.15; use `tsent` v0.3.10 or Docker v0.3.12
  and regenerate builders (#2042, #2043, #2045).
- update examples and companion package pins to 0.2.15, regenerate example
  builders, and align SQLite compilation and Bun authentication test types (#2044).

### Fixed

- preserve no-op edits when triggers remove all explicit field changes, without
  treating computed internal defaults as edits. Explicit internal assignments
  still persist. Requires regenerated builders with the updated runtime (#2041).
- give `EntSchemaWithTZ` the same conditional `updatedAt` behavior as
  `EntSchema` and `Timestamps` (#2041).

## [0.2.14]

### Changed

- update `@snowtop/ent` to 0.2.14 and `auto_schema` to 0.0.41; pin examples
  and companion packages to the published Ent release (#2036, #2037).

### Fixed

- persist fields marked `disableUserEditable` when set by internal builder code
  or defaults. Update inverse edges while preserving relationships shared by
  multiple fields and explicit edge operations (#2032).
- preserve parameter offsets in nested queries so composing `JSONBKeyInList`
  with other filters binds each value to the correct placeholder (#2031).
- accept GraphQL literal input records in struct and union fields, including
  nested lists, and preserve validation errors for unprintable values (#2029).
- avoid opening the Go codegen database pool until first use and close it when
  `tsent` commands finish (#2024).
- preserve trigger priority groups when individual triggers appear before and
  after an explicitly grouped trigger list (#2023).
- prevent custom GraphQL discovery from hanging when imported application code
  leaves a database pool or another event-loop handle open (#2022).
- update `uuid`, docs, test-helper, and standalone TypeScript package
  dependencies to patched versions (#2013).
- generate reversible migrations when an existing index's partial predicate changes,
  handle pending extension, enum, and column-type changes, restore extension schemas
  before dependent indexes on downgrade, and preserve literal percent signs in
  generated index migrations. Honor index exclusion filters and reject predicates
  referencing undeclared missing columns before replacing indexes. Reject foreign-key
  replacements across concurrent index operations and automatic rebinding of customized
  FK trigger modes, preserving
  constraint enforcement (#2028).
- avoid whitespace-only churn in generated `schema.py` and `schema.sql` files
  after repeated codegen runs (#2016).
- when GraphQL ID encoding is enabled, infer GraphQL Node fields for struct
  UUID fields whose `...Id` name matches an existing Ent schema, without
  requiring redundant edge metadata (#2021).
- fix creation defaults for immutable fields in generated builders (#2026).

## [0.2.13]

### Changed

- bump `@snowtop/ent` package metadata and exact references to 0.2.13 (#2012).

### Fixed

- support `graphql-upload@15.0.2` for built-in `gqlFileUpload` via an optional Ent upload wrapper (#2011).

## [0.2.12]

### Changed

- remove obsolete v0.1 migration docs and CLI support (#1997).
- bump `@snowtop/ent` package metadata and exact references to 0.2.12 (#2007).

### Fixed

- emit `assoc_edge_config` inserts after table creation in generated `schema.sql` files (#2009).
- allow UUID fields to accept canonical UUIDv6, UUIDv7, UUIDv8, and other UUID bit layouts without rejecting them during action validation (#2006).
- avoid misclassifying imported GraphQL enum custom types as scalars and stop emitting unused GraphQLByte custom metadata (#2004).
- preserve digit-sensitive generated DB column, TS enum, and GraphQL enum names after in-house case conversion changes (#2003).
- fix flaky Postgres test connection reuse in CI (#1998).
- avoid loading runtime-only GraphQL helper imports during JSON-mode custom GraphQL decorator discovery (#1999).
- use Prettier during codegen when a legacy `codegen.prettier` config is present (#2000).
- include Prettier in the development Docker image for legacy codegen formatting (#2000).

## [0.2.11]

### Changed

- pin JS and Python dependency declarations to locked versions (#1994).
- bump `@snowtop/ent` package metadata and exact references to 0.2.11 (#1995).

### Fixed

- prevent Bun script stdout truncation when schema/codegen JSON exceeds pipe buffering (#1992).
- load decorator-discovered custom GraphQL definitions when `customGraphQLJSONPath` is configured (#1993).

## [0.2.10]

### Added

- add a codegen feature matrix smoke suite for generated TypeScript, GraphQL, DB schema, and idempotence coverage (#1984).
- add optional Bun runtime and Bun native Postgres driver support (#1976).
- add Bun runtime coverage to the codegen feature matrix (#1986).

### Changed

- bump `@snowtop/ent` package metadata and exact references to 0.2.10 (#1991).

### Fixed

- avoid bogus dev-schema autogen diffs for already-upgraded branch schemas (#1990).
- decode GraphQL global IDs in action-only ID list inputs, including nested object-list inputs (#1988).

## [0.2.9]

### Fixed

- include the shared `parse_args` helper in the published package so CLI scripts can load without `MODULE_NOT_FOUND` (#1981).

## [0.2.8]

### Added

- add dev branch schema runtime configuration and state-file support for isolated Postgres dev schemas (#1947, #1951).
- make Biome the default formatter for generated TypeScript, using project-root `biome.json` or `biome.jsonc` when present and falling back to ent's bundled config.
- add Postgres type and computed query primitives, plus pgvector and PostGIS package support (#1956, #1957, #1958).
- add runtime metadata support for database extensions (#1953, #1954).

### Changed

- emit type-only imports and exports from generated action and GraphQL code for better Bun compatibility (#1943, #1944, #1945).
- reduce package dependencies by removing `graph-data-structure`, `memoizee`, `minimist`, `object-path`, and `json5` usage (#1960, #1961, #1962, #1963, #1968, #1969).
- stop persisting formatter settings in `.ent/schema.json`; Biome config files are now the source of truth.

### Fixed

- support UTF-8 pagination cursors (#1959).
- fix nondeterministic type imports in generated code.
- fix `transformWrite` handling for struct inputs (#1974).
- preserve significant underscores when sanitizing dev schema names (#1975).

## [0.2.7]

### Added

- allow configuring clause loader and ent loader privacy concurrency limits
- add loader/cache metrics hooks (#1939)

### Fixed

- avoid context cache collisions by including query shape options in cache keys (#1934)
- cap DataLoader caches and discarded loader list (#1935)
- pass context through batch loader paths to prime ContextCache (#1936)
- memoize assoc direct edge loader clause queries to avoid duplicate hits (#1940)
- reuse QueryDirectLoader cache entries for identical clauses (#1937)

## [0.2.6]

### Added

- avoid O(N^2) scan in assoc edge config loader (#1926)
- stabilize loader cache keys for orderby objects (#1927)
- load clause loaders concurrently with a configurable limit (#1928)
- support configuring DataLoader max batch size via `loaderMaxBatchSize` (#1929)
- parallelize ent loader per-row privacy checks with a configurable concurrency cap (#1930)

### Fixed

- cap DataLoader batches and chunk large loadMany ID queries to avoid oversized IN clauses

## [0.2.5]

### Fixed

- fix bug from format default values before saving (#1917)

## [0.2.4]

### Added

- DateType as string (#1887)
- support offset in QueryDataOptions for loadCustomData/loadCustomEnts (#1895)
- add global edge composite indices for extra edge fields (#1897)
- allow overrideAlias to be null to skip aliasing in clauses (#1901)
- concurrent index support (#1901)
- add partial indices (#1903)
- format default values before saving (#1912)

### Fixed 
- fix loadCustomCount custom clause query field aliasing (#1899)

## [0.2.2] - 2025-02-22
- ability to customize default ordering for an indexed edge (#1878)
- add ondelete option to fkey so it's customizable #1879

## [0.2.1] - 2025-01-01

### Added

- New privacy rules (#1869)

## [0.2.0] - 2024-11-17

### Breaking

- make generation of names (database columns, graphql names etc) more consistent (#1757). changes names for the following field types in schemas: 
  * `userID` field -> `userId` GraphQL field and `userId` TypeScript variable instead of `userID`
  * `foo2` field -> `foo2` database column instead of `foo_2` database column
  * `userIDs` field -> `userIds` GraphQL field and `userIds` TypeScript variable instead of `userIDs`
  * and a few other related changes
  * the existing names can be kept by using `storageKey` and `graphqlName` in the schema files so that there doesn't have to be any production impact.
  * standardizes on `Id` instead of `ID` so functions like `User.loadIDFromEmailAddress` become `User.loadIdFromEmailAddress`
- changes generated files for patterns to make them more customizable (#1760)

### Added

- join types (#1840)
- disableBase64Encode for uuid types (#1843)
- Adjust edge queries to support multiple sort columns (#1834)
- Allow async edge connections (#1829)
- Add hideFromGraphQL to InverseAssocEdge (#1766)
- change id in default pattern from `ID` to `id` (#1763)
  * references to `ID` in say foreign key definitions will have to be updated

### Fixed

- Save polymorphic types in structs (#1852)
- fix CustomClauseQuery in GraphQL ent fields (#1837)
- Allow input objects to have nested input objects (#1795)
- fix transformWrite formatting data incorrectly (#1783)


## [0.2.0-alpha.10] - 2024-11-13

### Fixed

- Save polymorphic types in structs (#1852)

## [0.2.0-alpha.9] - 2024-11-11

### Added

- join types (#1840)
- disableBase64Encode for uuid types (#1843)

## [0.2.0-alpha.8] - 2024-10-07

### Fixed

- fix CustomClauseQuery in GraphQL ent fields (#1837)

## [0.2.0-alpha.7] - 2024-10-01

### Added

- Adjust edge queries to support multiple sort columns (#1834)

## [0.2.0-alpha.6] - 2024-09-05

### Added

- Allow async edge connections (#1829)

## [0.2.0-alpha.5] - 2024-03-09

### Fixed

- Allow input objects to have nested input objects (#1795)

## [0.2.0-alpha.4] - 2024-03-01

### Fixed

- fix transformWrite formatting data incorrectly (#1783)

## [0.2.0-alpha.3] - 2024-02-29

### Added

- Add hideFromGraphQL to InverseAssocEdge (#1766)


## [0.2.0-alpha.2] - 2024-02-23

- change id in default pattern from `ID` to `id` (#1763)
  * references to `ID` in say foreign key definitions will have to be updated

## [0.2.0-alpha.1] - 2024-02-22

### Breaking

- make generation of names (database columns, graphql names etc) more consistent (#1757). changes names for the following field types in schemas: 
  * `userID` field -> `userId` GraphQL field and `userId` TypeScript variable instead of `userID`
  * `foo2` field -> `foo2` database column instead of `foo_2` database column
  * `userIDs` field -> `userIds` GraphQL field and `userIds` TypeScript variable instead of `userIDs`
  * and a few other related changes
  * the existing names can be kept by using `storageKey` and `graphqlName` in the schema files so that there doesn't have to be any production impact.
  * standardizes on `Id` instead of `ID` so functions like `User.loadIDFromEmailAddress` become `User.loadIdFromEmailAddress`
- changes generated files for patterns to make them more customizable (#1760)


## [0.1.26] - 2024-02-18

### Added

- Add an ability to specify field aliases on a per-field basis (#1753)

## [0.1.25] - 2024-02-11

### Added

- Forward overrideAlias to isNullClause (#1747)

## [0.1.24] - 2024-02-08

### Added

- Add ability to remove alias from order by clause or to specify alias for order by (#1745)

## [0.1.23] - 2024-01-21

### Added

- Validate that we can't have multiple patterns with the same name (#1733)

### Fixed

- fix issue with StructTypeAsList globalType fields during create (#1734)

## [0.1.22] - 2023-12-08

### Added

- add alias to QueryDataOptions (#1714)
- update a bunch of dependencies (#1728)

## [0.1.21] - 2023-10-14

### Added

- ability to configure exports for actions not to be default export (#1689)

## [0.1.20] - 2023-10-08

### Added

- support multiple joins and change the API to take a list instead of just one join (#1665).
- add BETA support for joins to CustomClauseQuery. API may change in the future (#1673).
- bump graphql peer dependency (#1674)
- instead of `RETURNING *` in actions, we indicate list of fields (#1677).

## [0.1.19] - 2023-10-08

### Fixed

- Fixed Custom Query soft delete (#1676)
