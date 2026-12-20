# Internal agent guidance

This file documents repository-wide development and testing expectations.
It is intended for contributors and automation working on this repo.

## Test ownership and placement

- Core functionality must have regression coverage in the package that owns the
  implementation. Add or extend the nearby test suite first:
  - TypeScript: colocated `ts/src/**/*.test.ts` (for example,
    `ts/src/action/orchestrator.test.ts` and `transformed_orchestrator.test.ts`).
  - Go: `*_test.go` in the implementing package, including generator/template
    logic in its owning package.
  - Python: the owning package's test directory, such as
    `python/auto_schema/tests/` for migration comparison, rendering, and replay.
- Runtime semantics such as defaults, validation, privacy, persistence,
  transactions, inverse-edge ownership, and transformed operations must not be
  tested only in codegen fixtures or example applications. Their regression
  tests must run through the owning package's normal test command.
- Keep fixture tests for generated output, generated consumer compatibility,
  and integration across codegen/runtime/DB boundaries. Add a small
  representative fixture test when that boundary matters; keep the core
  behavior and edge-case coverage in the owning package. A generator-only
  regression need not invent an unrelated runtime test.
- Fixtures and shared test helpers may supply schemas, entities, or data to
  package tests. This rule concerns ownership of test assertions, not a ban on
  test fixtures. Package tests may use real databases where behavior requires
  them; they should not require the full codegen matrix or an example app.
- When fixing a core bug first reproduced in a fixture, add the regression to
  the owning package and retain fixture coverage only for the distinct
  integration contract. Do not keep expanding a fixture into the core suite
  merely because it already has convenient setup.
- During review, check test placement as well as passing results. Identify the
  owning package regression and any additional fixture coverage in the handoff
  or PR description. A passing matrix does not replace core package coverage.

## Local testing

When changing code in `ts/`, validate in this order:

1. Run targeted package tests in `ts/` first.
2. If the change affects runtime behavior consumed by examples, rebuild `ts/dist`
   via `cd ts && npm run compile`.
3. Run only the relevant example tests while iterating.
4. Before landing broader runtime changes, run the full example matrix below.

Package-level commands:

- `cd ts && npm run lint`
- `cd ts && npm test -- --runInBand`
- `cd ts && npm test -- src/action/orchestrator.test.ts --runInBand`
- `cd ts && npm test -- src/action/transformed_orchestrator.test.ts --runInBand`
- `cd ts && npm run compile`

Codegen feature matrix:

- The matrix supplements the package tests described above; it is not the home
  for core runtime or migration regression suites.
- `go test ./internal/codegenmatrix -count=1`
- See `testdata/codegen_matrix/README.md` before adding schema/codegen options
  or generated-code regression coverage. New codegen inputs must be classified
  in `testdata/codegen_matrix/features.yml` as covered, skipped with a focused
  reason, delegated to an existing test, or non-codegen metadata. Prefer
  representative cross-feature interactions over exhaustive low-value
  combinations.
- The matrix includes SQLite and Postgres DB-codegen smoke fixtures. Postgres
  coverage runs when `DB_CONNECTION_STRING` or `ENT_CODEGEN_MATRIX_POSTGRES_URL`
  points at Postgres; otherwise that fixture skips in local runs. The Postgres
  smoke fixture runs Node/pg, Bun/pg and Bun/Bun SQL against the built package.
- The matrix includes Bun runtime coverage via fixture runtime variants. Install
  Bun locally before running the full matrix, or use
  `ENT_CODEGEN_MATRIX_RUNTIME=node` while iterating on Node-only changes.
- Core DB-rendered features should declare
  `dialect_coverage: [sqlite, postgres]` in the matrix catalog so the test
  enforces coverage in both DB fixtures. Dialect-specific behavior should
  declare only the dialect it needs. Put shared core DB schema inputs in
  `testdata/codegen_matrix/fixtures/_shared/core_db` so both SQLite and
  Postgres fixtures exercise the same source.

Example prerequisites:

- Use Node 24 when validating the current example package locks and Docker
  images.
- Use Docker Compose v2 (`docker compose`). The example npm scripts call this
  form directly.
- Run `npm install` inside each example before validation.
- Use the package-local TypeScript binary because the examples do not expose a
  uniform `tsc` script: `./node_modules/.bin/tsc --noEmit`.

Full Ent example validation matrix:

- `examples/simple`
  `cd examples/simple && npm install && npm run rebuild-image && npm run codegen && ./node_modules/.bin/tsc --noEmit && npm test -- --runInBand`
- `examples/todo-sqlite`
  `cd examples/todo-sqlite && npm install && npm rebuild better-sqlite3 && npm run rebuild-image && npm run codegen && ./node_modules/.bin/tsc --noEmit && npm test -- --runInBand`
- `examples/ent-rsvp/backend`
  `cd examples/ent-rsvp/backend && npm install && npm run rebuild-image && npm run codegen && ./node_modules/.bin/tsc --noEmit && npm test -- --runInBand`
- `examples/ent-local-guide`
  `cd examples/ent-local-guide && npm install && npm run codegen && ./node_modules/.bin/tsc --noEmit && POSTGRES_TEST_DB=ent-local-guide POSTGRES_PORT=54329 npm test -- --runInBand`
- `examples/ent-semantic-notes`
  `cd examples/ent-semantic-notes && npm install && npm run codegen && ./node_modules/.bin/tsc --noEmit && POSTGRES_TEST_DB=ent_semantic_notes POSTGRES_PORT=54330 npm test -- --runInBand`

For `examples/todo-sqlite`, `npm rebuild better-sqlite3` keeps the native
SQLite module aligned with the active Node ABI. For the Postgres-backed local
examples, `npm run codegen` starts the DB container before generating code; run
`npm run db:down` in `examples/ent-local-guide` and
`examples/ent-semantic-notes` after validation to stop those containers. If a
fresh Postgres or pgvector container races readiness and tests fail with an
initial connection reset, rerun after the container is accepting connections.

`examples/ent-rsvp/ent-rsvp-web` is frontend-only and does not use Ent codegen
or the Ent Docker image; validate it with its own package scripts when changing
that app.

How examples pick up local `@snowtop/ent` changes:

- `examples/ent-local-guide` and `examples/ent-semantic-notes` already map
  `@snowtop/ent` to local `../../ts/src` in Jest, so their tests exercise local
  TS changes directly.
- `examples/simple` and `examples/todo-sqlite` still use the installed package
  by default. Their normal `npm test` runs do not prove local `ts/` changes.
- When validating local `ts/` changes against `simple` or `todo-sqlite`, use a
  temporary Jest override (or equivalent local-only config change) that maps:
  - `^@snowtop/ent$` -> `<rootDir>/../../ts/src/index.ts`
  - `^@snowtop/ent/(.*)$` -> `<rootDir>/../../ts/src/$1`
- Do not rely on a published package version for local validation of runtime
  fixes. If a temporary example-only test override is added for local
  verification, revert it before finishing unless updating the example test
  wiring is part of the intended change.

## Changelog

- Put unreleased changes in a top-level `## [Unreleased]` section above the
  latest released version.
- Keep `### Added`, `### Changed`, and `### Fixed` subsections in that order
  under `## [Unreleased]`, and add PR-specific entries under the matching
  subsection instead of editing an already released version section.
- Include the actual PR number in each PR-specific entry once it is available.
- Do not add internal-only implementation, workflow, or repo-maintenance
  details to changelogs. Changelog entries should describe externally relevant
  behavior, release contents, dependency/version changes, or user-visible fixes.

## Release files

- Do not update `release_image/*.txt` unless the user explicitly asks for a
  Docker image release or release-image version bump. These files trigger Docker
  image builds and must move together intentionally.
- Publishing `auto_schema` to PyPI does not by itself require updating
  `release_image/auto_schema_version.txt`, `release_image/docker_version.txt`,
  or the `AUTO_SCHEMA_VERSION` arg in `ts/Dockerfile`. Update those only when
  cutting a Docker image that should consume the new PyPI package.
- Docker image workflows should validate release-image changes on pull requests
  without registry credentials or image pushes. Only push Docker images from a
  `push` workflow on `main`, and require an explicit release-image push flag
  such as `cd release_image && go run . --push`.

## Dev schema isolation (Postgres only)

Default contract:

- `include_public = false` by default (strict isolation).
- `search_path` is set to the dev schema only (public is opt-in).
- Alembic reflection/compare is limited to the dev schema when enabled.
- `alembic_version` is created in the dev schema.
- Registry writes are best-effort; failures should not block schema setup.
- Empty-DB compare flows (e.g. `all_sql`, `squash all`) must skip registry writes
  and must reflect only the dev schema to avoid false "non-empty" errors.

Opt-in public fallback:

- If `include_public = true`, `search_path` becomes `<dev_schema>, public`.
- Even with public in search_path, reflection/compare must still be limited
  to `<dev_schema>` to avoid autogen skipping dev-schema tables.

Schema filtering:

- When dev schema is active, exclude objects whose schema is not the dev schema.
- If schema is `None`, treat it as `public` and exclude it to prevent leakage.

Registry metadata:

- `public.ent_dev_schema_registry.branch_name` is best-effort metadata and may be empty; do not rely on it for behavior.
- State-file `branchName` in `src/schema/.ent/dev_schema.json` is different: when present, it is used for stale-branch protection.

Enablement & naming:

- `NODE_ENV=production` disables dev schemas everywhere.
- `ENT_DEV_SCHEMA_ENABLED` overrides config/state (force on/off).
- If config is provided, `devSchema.enabled` is authoritative; `schemaName` alone does not enable.
- If runtime config is provided to TS, it is self-sufficient: explicit `schemaName` wins, otherwise the current git branch is used directly.
- If no runtime config is provided, the generated state file is the fallback source of truth.
- `ignoreBranches` disables dev schemas on listed branches unless force-enabled via `ENT_DEV_SCHEMA_ENABLED=true`.
- Explicit `schemaName` is sanitized (lowercase, non-alnum -> `_`, trimmed, max 63 chars).
- If a sanitized name starts with a digit, prefix with `schema_`.
- Branch-derived names use `ent_dev_<branchSlug>_<hash>` (short SHA1).

Cross-layer flow (Go -> TS):

- Go codegen reads `ent.yml` and writes `src/schema/.ent/dev_schema.json`.
- TS runtime does not read `ent.yml`; it reads the state file only when no runtime config is provided.
- Runtime config passed to TS (`devSchema` in `setConfig`) does not consult the state file.
- Go auto_schema invokes Python auto_schema with `--db_schema` and `--db_schema_include_public`.

Branch mismatch:

- State-file mode fails closed if the current branch is missing or does not match the stored `branchName`.
- Explicit `schemaName` bypasses branch-derived naming and state mismatch checks.

Pruning:

- `devSchema.prune` is a codegen/tooling feature, not a TS runtime feature.
- TS runtime validates/touches schemas but does not prune on connection open.
- `tsent prune_schemas` must connect without runtime dev-schema setup so `--dry-run` remains non-destructive.
