import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Client } from "pg";
import { PostgresTestDatabase } from "../testutils/db/postgres_test_database";
import DB from "./db";
import { clearExtensionRuntimes, registerExtensionRuntime } from "./extensions";

// Jest runs this with node-postgres. CI also runs the same assertions under Bun.
const driver = "Bun" in globalThis ? "bun" : "pg";
const database = new PostgresTestDatabase();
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

test("loads and validates generated extension locations on " + driver, async () => {
  const cwd = process.cwd();
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "ent-db-extensions-"));
  const file = path.join(app, "src/schema/.ent/extensions.json");
  const start = (installSchema: string) => {
    fs.writeFileSync(file, JSON.stringify({
      extensions: [{ name: "hstore", installSchema }],
    }));
    DB.initDB({
      runtime: driver === "bun" ? "bun" : "node",
      postgresDriver: driver,
      connectionString: databaseURL().toString(),
    });
    const db = DB.getInstance();
    database.trackRuntimeDB(db);
    return db.getPool();
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    process.chdir(app);
    const pool = start("shared extensions");
    const { rows } = await pool.query("SHOW search_path");
    expect(rows[0].search_path).toBe("tenant_a, public");
    expect(DB.getExtensionSchema("hstore")).toBe("shared extensions");
    const wrong = start("public");
    await expect(wrong.query("SELECT 1")).rejects.toThrow("install schema");
  } finally {
    process.chdir(cwd);
    fs.rmSync(app, { recursive: true, force: true });
  }
});
