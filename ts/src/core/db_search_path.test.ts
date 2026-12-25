import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { And, Eq, ExtensionEq, ExtensionNotEq, TextIn } from "./clause";
import { ObjectLoaderFactory } from "./loaders/object_loader";
import { TestContext } from "../testutils/context/test_context";
import type { Data, Viewer } from "./base";
import { AlwaysAllowPrivacyPolicy } from "./privacy";
import { loadEnts, loadEntsList, loadRows } from "./ent";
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
    tag "shared extensions".citext UNIQUE, attrs "shared extensions".hstore,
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
      delete process.env.ENT_POSTGRES_DRIVER;
      loadConfig(
        defineConfig({
          runtime: "Bun" in globalThis ? "bun" : "node",
          postgresDriver: driver,
          extensions: [{ name: "citext", installSchema: "shared extensions" }],
        }),
      );
      const early = buildQuery({
        tableName: "items",
        fields: ["note"],
        clause: ExtensionEq("tag", "hello", "citext"),
      });
      expect(Eq("id", 1).clause(1)).toBe("id = $1");
      expect(() => ExtensionEq("tag", "hello", "missing")).toThrow(
        "installSchema",
      );
      expect(DB.instance).toBeUndefined();
      if (withYAML) {
        loadConfig();
      }
      const db = DB.getInstance();
      database.trackRuntimeDB(db);
      expect(db.db.postgresDriver).toBe(driver);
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
      DB.configureProject({});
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
  "extension helpers qualify only explicit comparisons on " + driver,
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
    const match = ExtensionEq("tag", "hello", "citext");
    const found = [{ note: "HELLO" }];
    expect(await loadRows({ ...items, clause: match })).toEqual(found);
    expect(buildQuery({ ...items, clause: match })).toContain(
      'i.tag OPERATOR("shared extensions".=) $1',
    );
    expect(Eq("tag", "hello").clause(1)).toBe("tag = $1");
    expect(TextIn("tag", ["a", "b"]).clause(1)).toBe("tag IN ($1, $2)");
    expect(
      await loadRows({
        ...items,
        clause: And(
          ExtensionEq("path", "a.b", "ltree"),
          ExtensionEq("attrs", "a=>b", "hstore"),
        ),
      }),
    ).toEqual(found);
    expect(
      await loadRows({
        ...items,
        clause: ExtensionNotEq("tag", "hello", "citext"),
      }),
    ).toEqual([]);
    expect(
      await loadRows({ ...items, clause: ExtensionEq("tag", null, "citext") }),
    ).toEqual([{ note: null }]);
    expect(await loadRows({ ...items, clause: Eq("note", "hello") })).toEqual(
      [],
    );
    const pool = db.getPool();
    for (const { name, type, value } of optionalTypes) {
      const predicate = ExtensionEq(type + "_value", value, name);
      expect(predicate.clause(1)).toContain('OPERATOR("public".=)');
      expect(await loadRows({ ...items, clause: predicate })).toEqual(found);
      const excluded = ExtensionNotEq(type + "_value", value, name);
      expect(await loadRows({ ...items, clause: excluded })).toEqual([]);
    }
    expect((await pool.query("SHOW search_path")).rows[0].search_path).toBe(
      "ent_feature",
    );
    expect(
      (await pool.query("SELECT to_regclass('public_only') AS t")).rows[0].t,
    ).toBeNull();
  },
);

test(
  "extension unique loaders retain request positions and filters on " + driver,
  async () => {
    loadConfig({
      extensions: [{ name: "citext", installSchema: "shared extensions" }],
      postgresDriver: driver,
      dbConnectionString: databaseURL().toString(),
      devSchema: { enabled: true, schemaName: "ent_feature" },
    });
    database.trackRuntimeDB(DB.getInstance());
    const options = {
      tableName: "items",
      fields: ["tag", "note"],
      key: "tag",
      fieldExtensions: new Map([["tag", "citext"]]),
      clause: Eq("note", "HELLO"),
    };
    const factory = new ObjectLoaderFactory(options);
    const row = { tag: "HELLO", note: "HELLO" };
    for (const context of [undefined, new TestContext()]) {
      const loader = factory.createLoader(context);
      expect(await loader.load("hEllo")).toEqual(row);
      expect(
        await loader.loadMany(["HELLO", "missing", "hello", "HELLO"]),
      ).toEqual([row, null, row, row]);
      const hidden = new ObjectLoaderFactory({
        ...options,
        clause: Eq("note", "hidden"),
      });
      expect(
        await hidden.createLoader(context).loadMany(["hello", "HELLO"]),
      ).toEqual([null, null]);
    }
  },
);

test(
  "ordered entity loads keep the database's primary key matches on " + driver,
  async () => {
    loadConfig({
      extensions: [{ name: "citext", installSchema: "shared extensions" }],
      postgresDriver: driver,
      dbConnectionString: databaseURL().toString(),
      devSchema: { enabled: true, schemaName: "ent_feature" },
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    await db
      .getPool()
      .query('CREATE TABLE roles (id "shared extensions".citext PRIMARY KEY)');
    await db.getPool().query("INSERT INTO roles VALUES ('Admin'), ('Guest')");
    class Role {
      readonly nodeType = "Role";
      readonly id: string;
      constructor(
        public viewer: Viewer,
        row: Data,
      ) {
        this.id = row.id;
      }
      getPrivacyPolicy() {
        return AlwaysAllowPrivacyPolicy;
      }
      __setRawDBData() {}
    }
    const select = { tableName: "roles", fields: ["id"] };
    const options = {
      ...select,
      ent: Role,
      loaderFactory: new ObjectLoaderFactory({
        ...select,
        key: "id",
        fieldExtensions: new Map([["id", "citext"]]),
      }),
    };
    const viewer = new TestContext().getViewer();
    const ids = ["guest", "missing", "ADMIN", "Guest", "admin"];
    const list = await loadEntsList(viewer, options, ...ids);
    expect(list.map((role) => role.id)).toEqual([
      "Guest",
      "Admin",
      "Guest",
      "Admin",
    ]);
    const byID = await loadEnts(viewer, options, ...ids);
    expect([...byID.keys()]).toEqual(["Guest", "Admin"]);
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
    const config = defineConfig({
      extensions: [{ name: "hstore", installSchema }],
    });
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
