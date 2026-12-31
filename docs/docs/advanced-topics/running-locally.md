---
sidebar_position: 5
---

# Running Locally

Use matching releases of the `tsent` CLI and `@snowtop/ent`. Node codegen
uses the `tsx` dependency bundled with the Ent package. Bun uses its own
TypeScript loader.

## Install the tools

Install [Go](https://go.dev/doc/install) 1.26 or later, Node 22.12+ or 24,
[Python](https://www.python.org/downloads/) 3.11 or later and
[ripgrep](https://github.com/BurntSushi/ripgrep#installation). On macOS,
`brew install ripgrep` provides the `rg` command.

From the root of the Ent checkout matching your application’s release, install
the CLI and make sure the Go binary directory is on your `PATH`.

```shell
go install ./tsent
python3 -m pip install auto_schema==0.0.44
npm install -g @biomejs/biome@2.4.7
```

In the application, install the matching `@snowtop/ent` package and add
TypeScript for typechecking and compilation.

```shell
npm install --save-dev typescript@7.1.2
```

Add `biome.json` or `biome.jsonc` at the project root to customize generated
code formatting. Otherwise `tsent codegen` uses Ent’s bundled Biome config.

See [ES modules and CommonJS](/docs/advanced-topics/configuration#es-modules-and-commonjs)
for module setup and the [CLI guide](/docs/advanced-topics/cli) for commands.
Choose one of the following ways to supply the database connection.

## DB_CONNECTION_STRING

Env variable `DB_CONNECTION_STRING` .
Run as follows:

```shell
  DB_CONNECTION_STRING=postgres://ola:@localhost/ent-starter tsent codegen
```

Note the change from `host.docker.internal` in `docker-compose.dev.yml` from the `ent-starter` repository to `localhost` .

## config/database.yml

To specify the database connection parts, can put the details in a yml file: `config/database.yml`

```yml title="config/database.yml"
dialect: postgres
database: ent-starter
user: ola
password: '' 
host: localhost
port: 5432
pool: 5
sslmode: disable

```

Run as follows:

```shell
  tsent codegen
```
