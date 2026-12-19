import { Client } from "pg";
import { PostgresTestDatabase } from "../testutils/db/postgres_test_database";
import DB from "./db";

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

test.each([false, true])(
  "dev search path on every " + driver + " connection with includePublic=%s",
  async (includePublic) => {
    const { user, password, host, port } = database.connection;
    const url = new URL(`postgres://${host}:${port}/${database.name}`);
    url.username = user;
    url.password = password;
    url.searchParams.set("application_name", "ent_test");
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
          ...(driver === "pg" ? { lock_timeout: "1s" } : {}),
        });
      }
    } finally {
      await reserved.release();
    }
  },
);
