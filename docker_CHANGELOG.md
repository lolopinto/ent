# CHANGELOG

All notable changes to the docker image will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Changelog for the npm version are [here](/CHANGELOG.md).

## [Unreleased]

### Added

- Copy `tsent` and its Python migration environment from the opt-in [tools image](release_image/README.md#using-the-tools-image). Consumers provide compatible Python 3.12 and libpq. The CLI embeds generation templates and the fallback Biome configuration, so it can run without a Go source tree (#2082).
- Include a software bill of materials for each published image architecture (#2064).

### Changed

- Docker v0.4.0-alpha.1 includes `tsent` v0.4.0-alpha.1 and `auto_schema` 0.0.45. Use the versioned Node 22, Node 24 or tools tags. The `latest` tag stays on the stable Node 24 dev image (#2131).
- Development images use TypeScript 7.1.2 and remove the legacy ts-node and SWC preloads. Install `@snowtop/ent@0.3.0-alpha.1` in your application to supply tsx for codegen (#2131).
- Require npm 11.21.3 or newer in the Node 22 and 24 images and pin Yarn to 1.22.22 (#2064).
- Release Docker v0.3.16 with `tsent` v0.3.12 and `auto_schema` 0.0.44. PostgreSQL snapshots resolve unpinned extension versions on the server where they are replayed (#2063).
- Release Docker v0.3.15 with `tsent` v0.3.11, `auto_schema` 0.0.43 and Go 1.26.12. The Node 22 and 24 images require at least 22.24.0 and 24.24.0 respectively (#2061).
- release Docker v0.3.14 with auto_schema 0.0.42 and Mako 1.4.3; retain tsent v0.3.10 and the patched Node 22 / 24 runtimes (#2048).
- prepare Docker v0.3.13 with the latest available Node 22 / 24 releases (minimum
  22.23.4 / 24.22.1), Bun 1.4.4, Python
  3.12.15 and updated pip/certificates; rebuild tsent with Go 1.26.10 (#2047).
- stop publishing images for end-of-life Node 20 (#2047).

### Fixed

- `tsent` preserves acronym casing in named GraphQL resolver exports for Bun so generated TypeScript compiles (#2138).
- regenerate fields, builders, pattern mixins, and action bases when `dbOnly`, `immutable`, or default action privacy changes (#2050).
- select the matching Node security minimum when overriding the standalone
  Dockerfile's Node major, while preserving explicit minimum overrides (#2047).
- preserve explicitly configured migration SSL modes; leave omitted modes to libpq defaults and `PGSSLMODE` (#2051).

## [0.3.12]

### Fixed

- enable SQLite codegen in arm64 images by cross-compiling tsent with its C
  dependency enabled. Includes tsent v0.3.10 and auto_schema 0.0.41 (#2045).

## [0.3.11]

Use v0.3.12 for SQLite codegen on arm64; this release omitted its C dependency.

### Changed

- release Docker v0.3.11 with tsent v0.3.10 and auto_schema 0.0.41; update
  example Docker images and regenerate builders for `@snowtop/ent` 0.2.15 (#2044).

### Fixed

- preserve imports for nested action input objects so regenerated GraphQL
  mutations compile when one action embeds another action's nested input (#2043).
- include the no-op edit builder fix; upgrade to `@snowtop/ent` 0.2.15 and
  regenerate builders to adopt it (#2041).

## [0.3.10] (incomplete)

Publication was cancelled after the Node 20 slim image; use v0.3.11.

### Changed

- release Docker v0.3.10 with tsent v0.3.9 and auto_schema 0.0.41 (#2042).

### Fixed

- generate builders that distinguish computed internal defaults from explicit
  edits, preserving no-op updates. Use with `@snowtop/ent` 0.2.15 and regenerate
  existing builders (#2041).

## [0.3.9]

### Changed

- release Docker image v0.3.9 with auto_schema 0.0.41 and tsent v0.3.8 (#2037).

### Fixed

- generate reversible partial-index migrations and preserve PostgreSQL index,
  foreign-key, enum, extension, and column-type dependency ordering (#2028).
- infer GraphQL Node fields for matching struct UUID fields (#2021).
- apply creation defaults for immutable fields and persist internally derived
  fields in generated builders (#2026, #2032).
- open the codegen database pool on demand and close it when commands finish
  (#2024).

## [0.3.8]

### Changed

- release Docker image v0.3.8 with auto_schema 0.0.40 and tsent v0.3.7 (#2017).

## [0.3.7]

### Changed

- release Docker image v0.3.7 with auto_schema 0.0.39 and tsent v0.3.6 (#2015).

### Fixed

- avoid generating redundant or plain btree migrations for existing Postgres
  full-text expression indexes (#2014).

## [0.3.6]

### Changed

- release Docker image v0.3.6 with auto_schema 0.0.38 and tsent v0.3.6 (#2010)

## [0.3.5]

### Changed

- release Docker image v0.3.5 with auto_schema 0.0.37 and tsent v0.3.6 (#2005)

## [0.3.4]

### Changed

- release Docker image v0.3.4 with auto_schema 0.0.37 and tsent v0.3.5 (#2001)

## [0.3.3]

### Added

- support running auto_schema against non-public Postgres schemas (#1946)
- add dev branch schema configuration and pruning commands (#1947, #1951)
- add schema metadata and auto_schema operations for Postgres extensions (#1953, #1955)
- add Postgres type metadata and computed query primitives to Go schema/codegen and auto_schema (#1956)

### Changed

- update auto_schema to the official Alembic package (#1923)
- update auto_schema to 0.0.36 and tsent to v0.3.4 with Alembic 1.18.4 and SQLAlchemy 2.0.49 (#1989)
- compare full-text index metadata through `pg_catalog` (#1966)
- replace Go string-case and error helper dependencies with in-repo or standard-library code (#1964, #1965)
- remove unused auto_schema date/datetime dependencies and add ty checks for auto_schema helpers (#1971, #1972, #1973)

### Fixed

- align Python build and runtime images on Debian bookworm so native `auto_schema` dependencies do not require a newer glibc than the final image provides (#1981).
- include `/go/bin` and `/opt/venv/bin` in the image `PATH` so `tsent` and `auto_schema` are available without per-project Dockerfile workarounds (#1981).
- fix types for struct list for on demand types (#1911)
- validate generated edge-table primary key names against identifier length limits (#1916)
- exclude action-only fields when embedding action inputs (#1914)
- fix builder codegen for list inverse edges (#1915)
- fix action custom inputs to use public field names when field privacy is enabled (#1918)
- make generated union types deterministic (#1919)
- fix missing generated union items (#1920)
- tighten dev schema runtime and prune behavior (#1951)

## [0.3.0]

### Added

- DateType as string (#1887)
- add global edge composite indices for extra edge fields (#1897)
- support concurrent index creation in auto_schema migrations (#1901)
- support partial indexes with WHERE clauses in schema indices (#1903)

### Fixed

- Fix optionality for default-provided action fields #1890
- fix struct fields that are fetchOnDemand and have a privacy policy (#1893)
- treat global schema changes as full codegen changes (#1898)

## [0.2.0-alpha.13]

### Added

- ability to customize default ordering for an indexed edge #1878
- add ondelete option to fkey so it's customizable #1879

## [0.2.0-alpha.12] 

### Added

- port .swcrc logic into central location and reuse #1862

### Fixes

- don't hardcode return type of custom mutations #1872
- ensure that custom imports are indicated as used so that we keep the import



## [0.2.0-alpha.10]

### Added

- Updated error when there's duplicate names in generated GraphQL Schema (#1857)

## [0.2.0-alpha.9] - 2024-11-11

### Fixed

- Fix UUID fields in struct fields (#1843)

## [0.2.0-alpha.8] - 2024-09-05

### Fixed

- Fix invalid generated TS "float" type (#1828)

## [0.2.0-alpha.6] - 2024-06-06

### Added

- add viewer to generated pattern types (#1800)
- add query methods to patterns for fieldEdge and foreignKeys defined in pattern (#1801)
- union type for patterns (#1810)


### Fixed

- stop ignoring actionOnlyFields in edge actions (#1811)


## [0.2.0-alpha.5] - 2024-03-09

### Fixed

- Allow input objects to have nested input objects (#1795)

## [0.2.0-alpha.4] - 2024-03-01

### Fixed

- fix generated date types (#1787)

## [0.2.0-alpha.3] - 2024-03-01

### Fixed

- make it so that fooId UUID fieldEdge works (#1779)
- fix @gqlField with gqlConnection and args with custom types (#1780)

## [0.2.0-alpha.2] - 2024-02-29

### Added

- Add hideFromGraphQL to InverseAssocEdge (#1766)
- Add support for @gqlField with gqlConnection and args (#1768)

### Fixed

- Fix graphql imports for custom files (#1775)
- Fix imports for custom objects in files (#1776)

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
- changes enum names with numbers fro FOO_1 to FOO1

## [0.1.17] - 2024-01-21

### Added

- Typescript user-defined type guard functions for patterns (#1735)

## [0.1.16] - 2023-12-09

### Fixed

- changed error message when changing database type to be more descriptive (#1726)
- fix disableBuilderType in UUIDType not respected when defaultValueOnCreate is true and disableUserGraphQLEditable is true (#1727)

## [0.1.15] - 2023-12-08

### Fixed

- Updated swc and ts-node to latest versions. Adds module to generated .swcrc used for graphql codegen (#1717)
- fix EdgeGroup actions sets incorrect ent type in DB (#1719)
- Fix id fields with disable user graphql editable (#1723)

## [0.1.14] - 2023-11-06

### Fixed

- fix #1706. take 2 but with edit actions (#1711)

## [0.1.13] - 2023-11-05

### Fixed

- Fix optional non-nullable field in action not being optional in certain actions (#1708)

## [0.1.12] - 2023-10-30

### Fixed

- Export interfaces and other types generated in mixin builders (#1704)

## [0.1.11] - 2023-10-14

### Added

- ability to configure exports for actions not to be default export (#1689)

## [0.1.10] - 2023-10-08

### Fixed

- Fix types.ts referencing itself in imports (#1678)
