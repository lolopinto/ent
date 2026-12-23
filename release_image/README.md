# Docker image releases

From this directory, `go run .` renders the supported images and prints the
build commands without building or publishing. `go run . --push` builds and
publishes them using the release versions in the adjacent `.txt` files.

## Using the tools image

Use `ghcr.io/lolopinto/ent:<docker-version>-tools` to copy Ent into an
application image that supplies its own runtime. The tools image starts from
`scratch` and contains only `tsent` and the Python virtual environment. It
has no shell, Python interpreter, Node or Bun. To run Ent directly in a
container, use the existing Node dev or slim tags.

**Supply Python 3.12 and libpq in the consuming image.** The virtual
environment uses the Python installed under `/usr/local` in the official
Debian trixie Python image. Keep the same Python and Debian versions, CPU
architecture and `/opt/venv` path. Check these requirements again when
upgrading. Both Linux AMD64 and ARM64 are supported.

Pass `--build-arg ENT_IMAGE=ghcr.io/lolopinto/ent:<docker-version>-tools`
with a published tools tag. This example checks the migration dependencies
during the consumer build.

```dockerfile
ARG ENT_IMAGE
FROM ${ENT_IMAGE} AS ent
FROM python:3.12.15-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends libpq5 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=ent /root/go/bin/tsent /usr/local/bin/tsent
COPY --from=ent /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"
RUN python -c "import psycopg2, alembic, auto_schema" && tsent --help >/dev/null
```

For migrations, copy both `src/schema/schema.py` and the entire
`src/schema/versions/` directory into the image. Preserve those paths relative
to the application directory, supply the database configuration and run
`tsent upgrade` from that directory. Without `schema.py`, the command exits
successfully without applying any migrations.

For code generation, also install the project's Node or Bun runtime,
`@snowtop/ent` and its dependencies, the configured formatter and ripgrep
for custom GraphQL discovery. The CLI embeds the code generation templates
and fallback Biome config. A project's `biome.json` or `biome.jsonc` still
takes precedence. No Go module directory needs to be copied.

## Publishing

The first tools release requires a tagged Go module containing the embedded
files. Pin that version in `tsent_version.txt` as part of the normal Docker
version bump. Pins through `v0.3.12` produce only the existing Node images.
For newer pins, the publisher builds `--target tools` once for both platforms
and validates the module's embedded files before publishing any Node images.
It uses a separate `cache-tools` cache, leaves `latest` on the current Node
development image and keeps the versioned module directory in the Node
images for existing consumers. The tools tag uses the Docker version.

To test locally with a compatible published CLI, run
`docker build --target tools --build-arg GOLANG_VERSION=<cli-version> -t ent-tools:local ts`
from the repository root, then use `--build-arg ENT_IMAGE=ent-tools:local`
in the consumer build. The default target is still the Node image.

## Node runtime versions

Node is installed from the selected major's repository. The image build rejects
an installed version below the minimum in `ts/check-node-version.sh` or from a different major.
Newer patches and minor releases within that major are accepted.

For the standalone `ts/Dockerfile`, `--build-arg NODE_VERSION=22` also selects
the Node 22 minimum by default. An explicit `--build-arg NODE_MIN_VERSION=...`
overrides that default. Unsupported majors fail the build.

Normal builds can reuse a previously validated Node installation from Docker's
cache. To fetch runtime packages again, add `--refresh-runtimes`:

```sh
# Preview the commands; no images are published.
go run . --refresh-runtimes

# Build and publish after approving a release.
go run . --push --refresh-runtimes
```

The refresh flag bypasses caching for `final-image`, which installs Node and
other final-image packages. Go compilation and the Python migration-tool stage
remain cacheable. Explicit version pins for other runtimes are unchanged.
Raising the Node minimum changes the installation layer and invalidates its
cache even without this flag. Consumers adopt the published image separately.

## Tests

`go test ./release_image` checks generation, CLI arguments, and (where `dpkg`
is available) the shared Node check script directly. Script cases use a stub
Node executable and the real Debian version comparator; no Dockerfile parsing
or image builds are required.

The standalone build-argument regression is an explicit integration test:

```sh
ENT_DOCKER_TESTS=1 go test ./release_image -run '^TestStandaloneDockerNodeOverride$' -count=1
```

Run that command from the repository root. It builds a local image with only
`NODE_VERSION=22` overridden, verifies its runtime, and removes its test tag.
It does not publish an image.
