import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { And, Eq, NotEq, TextIn, TextNotIn } from "./clause";
import { loadRows } from "./ent";
import { buildQuery } from "./query_impl";
import { defineConfig } from "../config";
import { loadConfig } from "./config";
import { Client } from "pg";
import { PostgresTestDatabase } from "../testutils/db/postgres_test_database";
import DB from "./db";
import { clearExtensionRuntimes, registerExtensionRuntime } from "./extensions";

// Jest runs this with node-postgres. CI also runs the same assertions under Bun.
const driver = "Bun" in globalThis ? "bun" : "pg";
const database = new PostgresTestDatabase();
const optionalTypes: { name: string; type: string; value: string }[] = [];
const previousURL = process.env.DB_CONNECTION_STRING;
const previousDatabase = process.env.PGDATABASE;

beforeAll(async () => {
  delete process.env.DB_CONNECTION_STRING;
  await database.create();
  // An ambient database must not replace the explicit connection target.
  process.env.PGDATABASE = "postgres";
  const client = new Client({
    ...database.connection,
    database: database.name,
  });
  database.trackClient(client);
  await client.connect();
  await client.query("CREATE SCHEMA ent_feature");
  await client.query("CREATE TABLE public.public_only (id int)");
  await client.query("CREATE SCHEMA tenant_a");
  // New connections should inherit this unless the app explicitly overrides it.
  await client.query(
    `ALTER DATABASE "${database.name}" SET search_path = tenant_a, public`,
  );
  await client.query('CREATE SCHEMA "shared extensions"');
  await client.query('CREATE EXTENSION hstore WITH SCHEMA "shared extensions"');
  await client.query('CREATE EXTENSION citext WITH SCHEMA "shared extensions"');
  await client.query('CREATE EXTENSION ltree WITH SCHEMA "shared extensions"');
  await client.query(`CREATE TABLE ent_feature.items (
    tag "shared extensions".citext, attrs "shared extensions".hstore,
    path "shared extensions".ltree, note text)`);
  await client.query(`INSERT INTO ent_feature.items VALUES
    ('HELLO', 'a=>b', 'a.b', 'HELLO'), (NULL, NULL, NULL, NULL)`);
  // Stock PostgreSQL CI covers citext, hstore and ltree. Also exercise
  // extension-specific equality on the pgvector and PostGIS test images.
  for (const ext of [
    { name: "vector", type: "vector", value: "[1,2,3]" },
    { name: "postgis", type: "geometry", value: "POINT (1 2)" },
    { name: "postgis", type: "geography", value: "POINT (1 2)" },
  ]) {
    const available = await client.query(
      "SELECT 1 FROM pg_available_extensions WHERE name = $1",
      [ext.name],
    );
    if (!available.rowCount) {
      continue;
    }
    await client.query(
      `CREATE EXTENSION IF NOT EXISTS ${ext.name} WITH SCHEMA public`,
    );
    await client.query(
      `ALTER TABLE ent_feature.items ADD COLUMN ${ext.type}_value public.${ext.type}`,
    );
    await client.query(
      `UPDATE ent_feature.items SET ${ext.type}_value = $1 WHERE note IS NOT NULL`,
      [ext.value],
    );
    optionalTypes.push(ext);
  }
  await client.query("CREATE TABLE ent_feature.plain (tag text)");
  await client.query("INSERT INTO ent_feature.plain VALUES ('HELLO')");
  await client.query(
    "CREATE TABLE ent_feature.records (source text DEFAULT 'branch')",
  );
  await client.query(
    "CREATE TABLE tenant_a.records (source text DEFAULT 'tenant_a')",
  );
  await client.query(
    "CREATE TABLE public.records (source text DEFAULT 'public')",
  );
});

afterAll(async () => {
  if (previousURL !== undefined) {
    process.env.DB_CONNECTION_STRING = previousURL;
  }
  if (previousDatabase === undefined) {
    delete process.env.PGDATABASE;
  } else {
    process.env.PGDATABASE = previousDatabase;
  }
  await database.close();
});

function databaseURL() {
  const { user, password, host, port } = database.connection;
  const url = new URL(`postgres://${host}:${port}/${database.name}`);
  url.username = user;
  url.password = password;
  return url;
}

test.each([false, true])(
  "nested extension startup on " + driver + " with YAML=%s",
  async (withYAML) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nested-ent-"));
    const app = path.join(dir, "backend");
    const state = path.join(app, "src", "schema", ".ent");
    const cwd = process.cwd();
    const previousDriver = process.env.ENT_POSTGRES_DRIVER;
    try {
      fs.mkdirSync(path.join(dir, ".git"));
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(
        path.join(state, "dev_schema.json"),
        JSON.stringify({ schemaName: "ent_feature" }),
      );
      fs.writeFileSync(
        path.join(app, "ent.yml"),
        "devSchema:\n  enabled: true\n  schemaName: tenant_a\n",
      );
      process.chdir(app);
      process.env.DB_CONNECTION_STRING = databaseURL().toString();
      process.env.ENT_POSTGRES_DRIVER = driver;
      loadConfig(
        defineConfig({
          extensions: [{ name: "citext", installSchema: "shared extensions" }],
        }),
      );
      const early = buildQuery({
        tableName: "items",
        fields: ["note"],
        clause: Eq("tag", "hello"),
      });
      expect(DB.instance).toBeUndefined();
      if (withYAML) {
        loadConfig();
      }
      const db = DB.getInstance();
      database.trackRuntimeDB(db);
      const query = "INSERT INTO records DEFAULT VALUES RETURNING source";
      const source = withYAML ? "tenant_a" : "branch";
      expect((await db.getPool().query(query)).rows).toEqual([{ source }]);
      expect(DB.getExtensionSchema("citext")).toBe("shared extensions");
      if (!withYAML) {
        expect((await db.getPool().query(early, ["hello"])).rows).toEqual([
          { note: "HELLO" },
        ]);
      }
    } finally {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.DB_CONNECTION_STRING;
      if (previousDriver === undefined) {
        delete process.env.ENT_POSTGRES_DRIVER;
      } else {
        process.env.ENT_POSTGRES_DRIVER = previousDriver;
      }
      Reflect.deleteProperty(DB, "instance");
      Reflect.deleteProperty(DB, "dialect");
      loadConfig({ extensions: [] });
    }
  },
);

test.each([false, true])(
  "dev search path on every " + driver + " connection with includePublic=%s",
  async (includePublic) => {
    const url = databaseURL();
    url.searchParams.set("application_name", "ent_test");
    if (driver === "bun") {
      url.searchParams.set("search_path", "public");
    }
    url.searchParams.set(
      "options",
      "-c statement_timeout=2500 -c search_path=public",
    );

    DB.initDB({
      runtime: driver === "bun" ? "bun" : "node",
      postgresDriver: driver,
      connectionString: url.toString(),
      cfg: { max: 2, options: "-c lock_timeout=1s" },
      devSchema: { enabled: true, schemaName: "ent_feature", includePublic },
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    const query = `SELECT current_database() AS db, current_setting('search_path') AS path,
      current_setting('application_name') AS app,
      current_setting('statement_timeout') AS timeout,
      current_setting('lock_timeout') AS lock_timeout,
      to_regclass('public_only') IS NOT NULL AS visible`;
    const reserved = await db.getNewClient();
    try {
      // Keep one connection checked out while the pool opens a second one.
      for (const client of [reserved, db.getPool()]) {
        const result = await client.query(query);
        expect(result.rows[0]).toMatchObject({
          path: includePublic ? "ent_feature,public" : "ent_feature",
          db: database.name,
          visible: includePublic,
          app: "ent_test",
          timeout: "2500ms",
          lock_timeout: "1s",
        });
      }
    } finally {
      await reserved.release();
    }
  },
);

test(
  "extension equality follows the column, including aliases and the first query on " +
    driver,
  async () => {
    const config = defineConfig({
      extensions: [
        ...["citext", "hstore", "ltree"].map((name) => ({
          name,
          installSchema: "shared extensions",
        })),
        ...Array.from(new Set(optionalTypes.map((t) => t.name)), (name) => ({
          name,
          installSchema: "public",
        })),
      ],
    });
    loadConfig({
      ...config,
      postgresDriver: driver,
      dbConnectionString: databaseURL().toString(),
      devSchema: { enabled: true, schemaName: "ent_feature" },
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    const items = { tableName: "items", alias: "i", fields: ["note"] };
    const match = Eq("tag", "hello");
    const found = [{ note: "HELLO" }];
    expect(await loadRows({ ...items, clause: match })).toEqual(found);
    const sql = buildQuery({ ...items, clause: match });
    expect(sql).toContain('i.tag OPERATOR("shared extensions".=)');
    expect(
      await loadRows({
        ...items,
        clause: And(Eq("path", "a.b"), Eq("attrs", "a=>b")),
      }),
    ).toEqual(found);
    expect(await loadRows({ ...items, clause: NotEq("tag", "hello") })).toEqual(
      [],
    );
    expect(await loadRows({ ...items, clause: Eq("tag", null) })).toEqual([
      { note: null },
    ]);
    for (const tags of [
      ["hello"],
      ["bye", "hello"],
      [...Array(75).fill("other"), "hello"],
    ]) {
      expect(await loadRows({ ...items, clause: TextIn("tag", tags) })).toEqual(
        found,
      );
      expect(
        await loadRows({ ...items, clause: TextNotIn("tag", tags) }),
      ).toEqual([]);
    }
    const plain = { ...items, clause: Eq("note", "hello") };
    expect(buildQuery(plain)).toBe(
      "SELECT i.note FROM items AS i WHERE i.note = $1",
    );
    expect(await loadRows(plain)).toEqual([]);
    expect(
      await loadRows({ tableName: "plain", fields: ["tag"], clause: match }),
    ).toEqual([]);
    expect(
      await loadRows({
        ...items,
        join: [
          { tableName: "plain", alias: "p", clause: Eq("tag", "HELLO", "p") },
        ],
        clause: And(match, NotEq("tag", "hello", "p")),
      }),
    ).toEqual(found);
    const pool = db.getPool();
    expect(
      (
        await pool.query(
          "SELECT note FROM items WHERE " + match.clause(1),
          match.values(),
        )
      ).rows,
    ).toEqual(found);
    for (const { type, value } of optionalTypes) {
      const predicate = Eq(type + "_value", value);
      const options = { ...items, clause: predicate };
      expect(buildQuery(options)).toContain('OPERATOR("public".=)');
      expect(await loadRows(options)).toEqual(found);
      const fragment = "SELECT note FROM items WHERE " + predicate.clause(1);
      expect((await pool.query(fragment, predicate.values())).rows).toEqual(
        found,
      );
    }
    await pool.query("CREATE TABLE late_items AS SELECT * FROM items");
    expect(
      await loadRows({ ...items, tableName: "late_items", clause: match }),
    ).toEqual(found);
    const excluded = TextNotIn("tag", ["other", null]);
    expect(
      (
        await pool.query(
          "SELECT note FROM items WHERE " + excluded.clause(1),
          excluded.values(),
        )
      ).rows,
    ).toEqual([]);
    expect((await pool.query("SHOW search_path")).rows[0].search_path).toBe(
      "ent_feature",
    );
    expect(
      (await pool.query("SELECT to_regclass('public_only') AS t")).rows[0].t,
    ).toBeNull();
  },
);

describe("production search path", () => {
  const previousEnv = process.env.NODE_ENV;
  beforeEach(() => {
    process.env.NODE_ENV = "production";
  });
  afterEach(() => {
    clearExtensionRuntimes();
    if (previousEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousEnv;
    }
  });

  test.each([
    ["database", "none"],
    ["database", "configured"],
    ["database", "registered"],
    ["URL", "none"],
    ["URL", "configured"],
    ["URL", "registered"],
    ["pool", "registered"],
  ])(
    "respects the %s tenant path with %s extensions on " + driver,
    async (source, extensions) => {
      if (extensions === "registered") {
        // Importing pgvector registers this default without explicit config.
        registerExtensionRuntime({
          name: "vector",
        });
      }
      const url = databaseURL();
      url.searchParams.set(
        "options",
        source === "URL"
          ? "-c statement_timeout=2500 -c search_path=tenant_a"
          : "-c statement_timeout=2500",
      );
      DB.initDB({
        runtime: driver === "bun" ? "bun" : "node",
        postgresDriver: driver,
        connectionString: url.toString(),
        cfg:
          source === "database"
            ? {}
            : {
                options:
                  source === "pool"
                    ? "-c search_path=tenant_a"
                    : "-c search_path=public",
              },
        devSchema: { enabled: true, schemaName: "ent_feature" },
        extensions:
          extensions === "configured"
            ? [{ name: "hstore", installSchema: "shared extensions" }]
            : [],
      });
      const db = DB.getInstance();
      database.trackRuntimeDB(db);
      const { rows } = await db.getPool().query(
        `INSERT INTO records DEFAULT VALUES RETURNING source,
          current_setting('search_path') AS path,
          current_setting('statement_timeout') AS timeout`,
      );
      expect(rows).toEqual([
        {
          source: "tenant_a",
          path: source === "database" ? "tenant_a, public" : "tenant_a",
          timeout: "2500ms",
        },
      ]);
    },
  );

  test.each([
    [undefined, "tenant_a, public"],
    ["--search_path=tenant_a", "tenant_a"],
  ])("extension defaults with pool options %s", async (options, expected) => {
    const url = databaseURL();
    url.searchParams.set("options", "-c statement_timeout=2500");
    DB.initDB({
      runtime: driver === "bun" ? "bun" : "node",
      postgresDriver: driver,
      connectionString: url.toString(),
      cfg: { options },
      extensions: [
        {
          name: "hstore",
          installSchema: "shared extensions",
        },
      ],
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    const { rows } = await db.getPool().query("SHOW search_path");
    expect(rows[0].search_path).toBe(expected);
  });
});

test("validates the application config on " + driver, async () => {
  const start = (installSchema: string) => {
    const config = defineConfig({ extensions: [{ name: "hstore", installSchema }] });
    loadConfig({
      ...config,
      runtime: driver === "bun" ? "bun" : "node",
      postgresDriver: driver,
      dbConnectionString: databaseURL().toString(),
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    return db.getPool();
  };
  const pool = start("shared extensions");
  const { rows } = await pool.query("SHOW search_path");
  expect(rows[0].search_path).toBe("tenant_a, public");
  expect(DB.getExtensionSchema("hstore")).toBe("shared extensions");
  expect(() => loadConfig({ extensions: [] })).toThrow("before opening");
  const wrong = start("public");
  await expect(wrong.query("SELECT 1")).rejects.toThrow("install schema");
});
