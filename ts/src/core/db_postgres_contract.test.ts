import { clearExtensionRuntimes, registerExtensionRuntime } from "./extensions";
import { TypeOverrides } from "pg";
import { DateTime } from "luxon";
import DB, { Dialect, defaultTimestampParser, getSQLState } from "./db";
import { loadConfig } from "./config";
import { Eq, sensitiveValue } from "./clause";
import { convertDBDateList, convertNullableDBDateList } from "./convert";
import { ContextCache } from "./context";
import { setLogLevels, clearLogLevels } from "./logger";
import { MockLogs } from "../testutils/mock_log";
import { buildInsertQuery, buildUpdateQuery, loadRows } from "./ent";
import { ObjectLoaderFactory } from "./loaders";
import { TempDB, getSchemaTable } from "../testutils/db/temp_db";
import {
  SimpleAction,
  User,
  getBuilderSchemaFromFields,
} from "../testutils/builder";
import { LoggedOutViewer } from "./viewer";
import { WriteOperation } from "../action";
import {
  JSONType,
  JSONBType,
  JSONBTypeAsList,
  StructType,
  StringType,
  StringListType,
} from "../schema";

const tdb = new TempDB(Dialect.Postgres);
const bun = "Bun" in globalThis;
const driver = bun && process.env.ENT_POSTGRES_DRIVER !== "pg" ? "bun" : "pg";
const previousURL = process.env.DB_CONNECTION_STRING;

beforeAll(async () => {
  await tdb.beforeAll(false);
  await tdb.getPostgresClient().query(`
    CREATE SCHEMA ent_feature;
    CREATE TABLE json_keys (id int, body jsonb);
    INSERT INTO json_keys VALUES (1, '{"tenant":1}'), (2, to_jsonb('{"tenant":1}'::text));
    INSERT INTO json_keys VALUES (3, NULL), (4, '{}'), (5, '{"tenant":null}'),
      (6, '{"logValue":"field"}'), (7, '[1,2]'), (8, 'null'), (9, '{"tenant":"ABC"}');
    CREATE TABLE public.marker (source text);
    INSERT INTO public.marker VALUES ('public');
    CREATE TABLE ent_feature.marker (source text);
    INSERT INTO ent_feature.marker VALUES ('feature');
    CREATE TABLE public.public_only (id int);
  `);
});

afterAll(async () => {
  if (previousURL !== undefined) {
    process.env.DB_CONNECTION_STRING = previousURL;
  }
  await tdb.afterAll();
});

function connect(overrides: Parameters<typeof DB.initDB>[0] = {}) {
  DB.initDB({
    runtime: bun ? "bun" : "node",
    postgresDriver: driver,
    db: {
      host: "localhost",
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: tdb.getDB(),
      max: 2,
    },
    ...overrides,
  });
  tdb.trackRuntimeDB();
  return DB.getInstance();
}

test("preserves JSON storage through action inserts and edits", async () => {
  connect();
  const schema = getBuilderSchemaFromFields(
    {
      doc: JSONType(),
      payload: JSONBType({ storageKey: "body" }),
      prefs: StructType({ tsType: "Prefs", fields: { theme: StringType() } }),
      items: JSONBTypeAsList(),
      scalar: JSONBType({ nullable: true }),
      label: StringType(),
      tags: StringListType(),
    },
    User,
  );
  await tdb.create(getSchemaTable(schema, Dialect.Postgres));
  const viewer = new LoggedOutViewer();
  const label = '{"valid":"text"}';
  const tags = ["a,b", "quoted", label];
  let user: User | null = null;
  for (const [theme, scalar] of [
    ["dark", label],
    ["light", false],
    ["blue", 5],
    ["gray", null],
  ] as const) {
    const data = { theme };
    const fields = new Map<string, any>(
      Object.entries({
        doc: data,
        payload: data,
        prefs: data,
        items: [data],
        scalar,
        label,
        tags,
      }),
    );
    user = await new SimpleAction(
      viewer,
      schema,
      fields,
      user ? WriteOperation.Edit : WriteOperation.Insert,
      user,
    ).saveX();
    // Inspect PostgreSQL itself. A generated converter can conceal double encoding.
    const { rows } = await tdb.getPostgresClient().query(
      `
      SELECT json_typeof(doc) AS doc_type, jsonb_typeof(body) AS body_type,
        prefs->>'theme' AS theme, jsonb_typeof(items) AS items_type,
        items->0->>'theme' AS item, scalar, scalar IS NULL AS sql_null, label, tags
      FROM users WHERE id = $1`,
      [user.id],
    );
    expect(rows).toEqual([
      {
        doc_type: "object",
        body_type: "object",
        theme,
        items_type: "array",
        item: theme,
        scalar,
        sql_null: scalar === null,
        label,
        tags,
      },
    ]);
    expect(user.data.body).toEqual(data);
  }
});

test.each([false, true])(
  "dev schema on pooled and reserved connections with includePublic=%s",
  async (includePublic) => {
    const db = connect({
      devSchema: { enabled: true, schemaName: "ent_feature", includePublic },
    });
    const reserved = await db.getNewClient();
    try {
      for (const client of [reserved, db.getPool()]) {
        const res =
          await client.query(`SELECT current_schema() AS schema, source,
        to_regclass('public_only') IS NOT NULL AS visible FROM marker`);
        expect(res.rows).toEqual([
          { schema: "ent_feature", source: "feature", visible: includePublic },
        ]);
      }
    } finally {
      await reserved.release();
    }
  },
);

test("forwards connection settings to PostgreSQL", async () => {
  const db = connect({
    db: {
      host: "localhost",
      database: tdb.getDB(),
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      application_name: "ent_contract",
      statement_timeout: 6789,
      options: "-c lock_timeout=5s",
      idle_in_transaction_session_timeout: 30000,
    },
  });
  const { rows } = await db.getPool()
    .query(`SELECT current_setting('application_name') AS app,
    current_setting('statement_timeout') AS timeout,
    current_setting('lock_timeout') AS lock_timeout,
    current_setting('idle_in_transaction_session_timeout') AS idle`);
  expect(rows).toEqual([
    { app: "ent_contract", timeout: "6789ms", lock_timeout: "5s", idle: "30s" },
  ]);
});

test("PostgreSQL date lists preserve null elements and calendar dates", async () => {
  const { rows } = await connect().getPool().query(
    "SELECT ARRAY[DATE '2026-02-13', NULL, DATE '2026-02-15'] AS dates",
  );
  const expected = ["2026-02-13", null, "2026-02-15"];
  expect(convertDBDateList(rows[0].dates)).toEqual(expected);
  expect(convertNullableDBDateList(rows[0].dates)).toEqual(expected);
  expect(convertNullableDBDateList(null)).toBeNull();
});

test("raw parameters distinguish JSON objects from JSON-looking text", async () => {
  const db = connect();
  const object = { enabled: true };
  const text = JSON.stringify(object);
  const { rows } = await db
    .getPool()
    .query("SELECT $1::jsonb AS obj, $2::text AS label", [object, text]);
  expect(rows).toEqual([{ obj: object, label: text }]);
});

test("dev path wins over URL options without losing unrelated settings", async () => {
  const url = new URL("postgres://localhost:5432/" + tdb.getDB());
  url.username = process.env.POSTGRES_USER || "";
  url.password = process.env.POSTGRES_PASSWORD || "";
  url.searchParams.set(
    "options",
    "-c search_path=public -c statement_timeout=4567",
  );
  url.searchParams.set("application_name", "url-test");
  if (driver === "bun") {
    url.searchParams.set("search_path", "public");
  }
  const db = connect({
    connectionString: url.toString(),
    cfg: { max: 2, options: "-c lock_timeout=2s" },
    devSchema: { enabled: true, schemaName: "ent_feature" },
  });
  const { rows } = await db.getPool().query(`SELECT current_schema() AS schema,
    current_setting('statement_timeout') AS timeout, current_setting('lock_timeout') AS lock_timeout,
    current_setting('application_name') AS app`);
  expect(rows).toEqual([
    {
      schema: "ent_feature",
      timeout: "4567ms",
      lock_timeout: "2s",
      app: "url-test",
    },
  ]);
});

test("an extension in public cannot implicitly opt into public fallback", async () => {
  await tdb.getPostgresClient().query("CREATE EXTENSION hstore SCHEMA public");
  const db = connect({
    devSchema: { enabled: true, schemaName: "ent_feature" },
    extensions: [{ name: "hstore", installSchema: "public" }],
  });
  const { rows } = await db
    .getPool()
    .query("SELECT to_regclass('public_only') IS NULL AS isolated");
  expect(rows).toEqual([{ isolated: true }]);
});

test("an explicit URL takes precedence over PGDATABASE", async () => {
  const previous = process.env.PGDATABASE;
  try {
    process.env.PGDATABASE = "postgres";
    const url = new URL("postgres://localhost:5432/" + tdb.getDB());
    url.username = process.env.POSTGRES_USER || "";
    url.password = process.env.POSTGRES_PASSWORD || "";
    const db = connect({ connectionString: url.toString() });
    const { rows } = await db
      .getPool()
      .query("SELECT current_database() AS name");
    expect(rows[0].name).toBe(tdb.getDB());
  } finally {
    if (previous === undefined) {
      delete process.env.PGDATABASE;
    } else {
      process.env.PGDATABASE = previous;
    }
  }
});

test("an explicit PostgreSQL storage type overrides a JSONB field's logical type", async () => {
  connect();
  // Like PostGIS points, the field exposes a structured value but formats
  // a different physical type. Use a built-in type to keep CI self-contained.
  class Ticket extends User {}
  const point = JSONBType();
  point.type.postgresType = "point";
  point.format = (val) => `(${val.x},${val.y})`;
  const schema = getBuilderSchemaFromFields({ point }, Ticket);
  await tdb.create(getSchemaTable(schema, Dialect.Postgres));
  const reader = tdb.getPostgresClient();
  await reader.query(
    "ALTER TABLE tickets ALTER COLUMN point TYPE point USING NULL::point",
  );
  await new SimpleAction(
    new LoggedOutViewer(),
    schema,
    new Map([["point", { x: 1, y: 2 }]]),
    WriteOperation.Insert,
    null,
  ).saveX();
  const result = await reader.query("SELECT point::text AS value FROM tickets");
  expect(result.rows).toEqual([{ value: "(1,2)" }]);
});

test("reports the database SQLSTATE on the original driver error", async () => {
  const db = connect();
  const err = await db
    .getPool()
    .query("SELECT 1 / 0")
    .catch((error) => error);
  expect(err).toBeInstanceOf(Error);
  expect(getSQLState(err)).toBe("22012");
  expect(getSQLState(new Error("local"))).toBeUndefined();
});

if (driver === "bun") {
  test("native sessions reject pg-only query timeouts", () => {
    expect(() =>
      connect({ db: { database: tdb.getDB(), query_timeout: 500 } }),
    ).toThrow(/query_timeout.*statement_timeout/);
  });
}

// A JSON string containing the document text is a different JSONB value.
test.each([false, true])(
  "JSONB conflict reloads the document with a competing string=%s",
  async (competing) => {
    connect();
    class Lookup extends User {}
    class RecordKey extends User {}
    const schema = getBuilderSchemaFromFields(
      {
        tenant: StringType(),
        payload: JSONBType({ storageKey: "body", sensitive: true }),
      },
      competing ? Lookup : RecordKey,
    );
    const table = getSchemaTable(schema, Dialect.Postgres);
    await tdb.create(table);
    await tdb
      .getPostgresClient()
      .query(`ALTER TABLE ${table.name} ADD UNIQUE (tenant, body)`);
    const upsert = (payload: unknown, tenant?: string) => {
      const action = new SimpleAction(
        new LoggedOutViewer(),
        schema,
        new Map<string, any>([
          ["tenant", "shared"],
          ["payload", payload],
        ]),
        WriteOperation.Insert,
        null,
      );
      if (tenant) {
        const { loaderOptions } = action.builder.orchestrator.__getOptions();
        loaderOptions.loaderFactory = new ObjectLoaderFactory({
          tableName: table.name,
          key: "id",
          fields: loaderOptions.fields,
          clause: Eq("tenant", tenant),
        });
      }
      action.builder.orchestrator.setOnConflictOptions({
        onConflictCols: ["tenant", "body"],
      });
      return action.saveX();
    };
    const payload = { theme: "dark" };
    const first = await upsert(payload);
    if (competing) {
      const other = await upsert(JSON.stringify(payload));
      expect(other.id).not.toBe(first.id);
    }
    const logs = new MockLogs();
    logs.mock();
    setLogLevels("query");
    try {
      const reloaded = await upsert(payload);
      expect(reloaded.id).toBe(first.id);
      expect(reloaded.data.body).toEqual(payload);
    } finally {
      clearLogLevels();
      logs.restore();
    }
    const reload = logs.logs.find(
      ({ query }) => query?.startsWith("SELECT") && query.includes("body ="),
    );
    expect(reload.values).toEqual([
      "shared",
      "*".repeat(JSON.stringify(payload).length),
    ]);
    // A loader's tenant predicate adds a parameter after the conflict key.
    expect((await upsert(payload, "shared")).id).toBe(first.id);
    await expect(upsert(payload, "other")).rejects.toThrow(
      "ent was not created",
    );
  },
);

test("URL session values override pool settings even with a dev schema", async () => {
  const url = new URL("postgres://localhost:5432/" + tdb.getDB());
  url.username = process.env.POSTGRES_USER || "";
  url.password = process.env.POSTGRES_PASSWORD || "";
  url.searchParams.set("application_name", "explicit");
  url.searchParams.set("statement_timeout", "100");
  url.searchParams.set("lock_timeout", "678");
  url.searchParams.set("idle_in_transaction_session_timeout", "12345");
  const db = connect({
    connectionString: url.toString(),
    cfg: {
      fallback_application_name: "fallback",
      statement_timeout: 0,
      lock_timeout: 89,
      idle_in_transaction_session_timeout: 11111,
    },
    devSchema: { enabled: true, schemaName: "ent_feature" },
  });
  const { rows } = await db.getPool().query(`SELECT current_schema() AS schema,
    current_setting('application_name') AS app,
    current_setting('statement_timeout') AS timeout,
    current_setting('lock_timeout') AS lock_timeout,
    current_setting('idle_in_transaction_session_timeout') AS idle`);
  expect(rows[0]).toEqual({
    schema: "ent_feature",
    app: "explicit",
    timeout: "100ms",
    lock_timeout: "678ms",
    idle: "12345ms",
  });
  await expect(db.getPool().query("SELECT pg_sleep(0.25)")).rejects.toThrow(
    /statement timeout/,
  );
});

if (driver === "pg") {
  test("pool defaults respect caller parsers without borrowing unrelated overrides", async () => {
    const parent = new TypeOverrides();
    parent.setTypeParser(1082, (value) => "custom " + value);
    const types = new TypeOverrides(parent);
    types.setTypeParser(1009, () => ["custom text"]);
    const db = connect({
      db: {
        host: "localhost",
        database: tdb.getDB(),
        user: process.env.POSTGRES_USER,
        password: process.env.POSTGRES_PASSWORD,
        types,
      },
    });
    const { rows } = await db
      .getPool()
      .query(
        "SELECT DATE '2024-01-02' AS day, ARRAY[DATE '2024-01-02'] AS days, ARRAY['a']::text[] AS labels",
      );
    expect(rows).toEqual([
      {
        day: "custom 2024-01-02",
        days: ["2024-01-02"],
        labels: ["custom text"],
      },
    ]);
  });
}

test("a broken pipe is not a PostgreSQL SQLSTATE", () => {
  const err = Object.assign(new Error("write EPIPE"), {
    code: "EPIPE",
    errno: -32,
    syscall: "write",
  });
  expect(getSQLState(err)).toBeUndefined();
});

const documentKey = JSON.stringify({ tenant: 1 });
const jsonKeys = { tableName: "json_keys", fields: ["id"] };

test("redacted JSONB equality binds the same document as plain equality", async () => {
  connect();
  const clause = Eq("body", sensitiveValue(documentKey), undefined, "jsonb");
  expect(clause.logValues()).toEqual(["*".repeat(documentKey.length)]);
  expect(await loadRows({ ...jsonKeys, clause })).toEqual([{ id: 1 }]);
});

test("a cached equality lookup distinguishes the JSON binding type", async () => {
  connect();
  const context = {
    cache: new ContextCache(),
    getViewer: () => new LoggedOutViewer(),
  };
  const untyped = Eq("body", documentKey);
  const typed = Eq("body", documentKey, undefined, "jsonb");
  const original = await loadRows({ ...jsonKeys, clause: untyped });
  expect(await loadRows({ ...jsonKeys, context, clause: untyped })).toEqual(
    original,
  );
  expect(await loadRows({ ...jsonKeys, context, clause: typed })).toEqual([
    { id: 1 },
  ]);
  expect(typed.instanceKey()).not.toBe(untyped.instanceKey());
  expect(typed.instanceKey()).toBe(
    Eq("body", sensitiveValue(documentKey), undefined, "jsonb").instanceKey(),
  );
  expect(typed.instanceKey()).not.toBe(
    Eq("body", documentKey, undefined, "json").instanceKey(),
  );
});

test("plain object equality never shares a cached result with a different document", async () => {
  connect();
  const context = {
    cache: new ContextCache(),
    getViewer: () => new LoggedOutViewer(),
  };
  const lookup = (value: unknown) =>
    loadRows({ ...jsonKeys, context, clause: Eq("body", value) });
  expect(await lookup({})).toEqual([{ id: 4 }]);
  expect(await lookup(sensitiveValue({ tenant: null }))).toEqual([{ id: 5 }]);
  expect(await lookup({ tenant: 1 })).toEqual([{ id: 1 }]);
  expect(Eq("body", { tenant: 1 }).instanceKey()).not.toBe(
    Eq("body", documentKey).instanceKey(),
  );
  expect(Eq("body", ["x", "y"]).instanceKey()).not.toBe(
    Eq("body", ["x,y"]).instanceKey(),
  );
});

test("unique JSON keys use the field format and preserve loader filters", async () => {
  connect();
  const field = StructType({
    tsType: "Key",
    fields: {
      tenantId: StringType({ storageKey: "tenant", toUpperCase: true }),
    },
  });
  const factory = (id: number) =>
    new ObjectLoaderFactory({
      ...jsonKeys,
      key: "body",
      clause: Eq("id", id),
    });
  const ctx = {
    cache: new ContextCache(),
    getViewer: () => new LoggedOutViewer(),
  };
  for (const context of [undefined, ctx]) {
    expect(
      await factory(9)
        .createLoader(context)
        .loadUnique({ tenantId: "abc" }, field),
    ).toEqual({ id: 9 });
    expect(
      await factory(4)
        .createLoader(context)
        .loadUnique({ tenantId: "abc" }, field),
    ).toBeNull();
    expect(
      await factory(2)
        .createLoader(context)
        .loadUnique(documentKey, JSONBType()),
    ).toEqual({ id: 2 });
  }
});

test("cached float array predicates distinguish non-finite elements and SQL null", async () => {
  const pool = connect().getPool();
  await pool.query(`CREATE TABLE float_keys AS SELECT * FROM (VALUES
    (1, ARRAY['NaN'::float8]), (2, ARRAY['Infinity'::float8]),
    (3, ARRAY[NULL::float8]), (4, ARRAY['-Infinity'::float8])
  ) AS t(id, vals)`);
  const context = {
    cache: new ContextCache(),
    getViewer: () => new LoggedOutViewer(),
  };
  const keys = [NaN, Infinity, null, -Infinity];
  const ids: number[] = [];
  for (const key of keys) {
    const options = {
      tableName: "float_keys",
      fields: ["id"],
      clause: Eq("vals", [key]),
    };
    const [row] = await loadRows({ ...options, context });
    ids.push(row.id);
  }
  expect(ids).toEqual([1, 2, 3, 4]);
});

test("typed JSONB equality binds raw boolean and numeric scalars", async () => {
  await connect()
    .getPool()
    .query(
      "INSERT INTO json_keys VALUES (11, 'false'), (12, '0'), (13, '1.25')",
    );
  for (const [id, value] of [
    [11, false],
    [12, 0],
    [13, 1.25],
  ] as const) {
    expect(
      await loadRows({
        ...jsonKeys,
        clause: Eq("body", sensitiveValue(value), undefined, "jsonb"),
      }),
    ).toEqual([{ id }]);
  }
});

test("typed JSON and JSONB writes preserve primitive values and masking", async () => {
  const pool = connect().getPool();
  await pool.query("CREATE TABLE scalar_docs (id int, doc json, body jsonb)");
  const base = {
    tableName: "scalar_docs",
    jsonColumns: new Map([
      ["doc", "json" as const],
      ["body", "jsonb" as const],
    ]),
  };
  const [insert, values, masks] = buildInsertQuery(
    {
      ...base,
      fields: { id: 1, doc: false, body: 0 },
      fieldsToLog: { id: 1, doc: "hidden", body: "hidden" },
    },
    "RETURNING doc, body",
  );
  expect(masks).toEqual([1, "hidden", "hidden"]);
  expect((await pool.query(insert, values)).rows).toEqual([
    { doc: false, body: 0 },
  ]);
  const [update, edits] = buildUpdateQuery(
    {
      ...base,
      fields: { doc: -1.25, body: true },
      whereClause: Eq("id", 1),
    },
    "RETURNING doc, body",
  );
  expect((await pool.query(update, edits)).rows).toEqual([
    { doc: -1.25, body: true },
  ]);
});

test("typed insert, update and comparison share JSON encoding and redaction", async () => {
  const db = connect();
  const jsonColumns = new Map([["body", "jsonb" as const]]);
  const options = {
    tableName: "json_keys",
    fields: { body: [8, 9] },
    fieldsToLog: { body: "masked" },
    jsonColumns,
  };
  const [insert, values, logged] = buildInsertQuery(options, "RETURNING body");
  const clause = Eq("body", [8, 9], undefined, "jsonb");
  expect(values).toEqual(clause.values());
  expect(logged).toEqual(["masked"]);
  expect((await db.getPool().query(insert, values)).rows).toEqual([
    { body: [8, 9] },
  ]);
  const [update, edits, logs] = buildUpdateQuery(
    {
      ...options,
      fields: { body: [9, 8] },
      whereClause: Eq("body", sensitiveValue([8, 9]), undefined, "jsonb"),
    },
    "RETURNING body",
  );
  expect(edits).toEqual(["[9,8]", "[8,9]"]);
  expect(logs).toEqual(["masked", "***"]);
  expect((await db.getPool().query(update, edits)).rows).toEqual([
    { body: [9, 8] },
  ]);
});

test("cached JSONB lookups distinguish omitted keys from explicit nulls", async () => {
  connect();
  const context = {
    cache: new ContextCache(),
    getViewer: () => new LoggedOutViewer(),
  };
  const lookup = (value: unknown) =>
    loadRows({
      ...jsonKeys,
      context,
      clause: Eq("body", value, undefined, "jsonb"),
    });
  expect(await lookup({})).toEqual([{ id: 4 }]);
  expect(await lookup(sensitiveValue({ tenant: null }))).toEqual([{ id: 5 }]);
  expect(await lookup({ tenant: 1 })).toEqual([{ id: 1 }]);
});

test("redacted SQL null stays distinct from a JSON null", async () => {
  connect();
  const clause = Eq("body", sensitiveValue(null), undefined, "jsonb");
  expect(await loadRows({ ...jsonKeys, clause })).toEqual([{ id: 3 }]);
  expect(clause.values()).toEqual([]);
  expect(clause.logValues()).toEqual([]);
  expect(
    await loadRows({
      ...jsonKeys,
      clause: Eq("body", "null", undefined, "jsonb"),
    }),
  ).toEqual([{ id: 8 }]);
});

test("a JSON property called logValue is ordinary data", async () => {
  connect();
  const clause = Eq("body", { logValue: "field" }, undefined, "jsonb");
  expect(await loadRows({ ...jsonKeys, clause })).toEqual([{ id: 6 }]);
});

test("JSONB array equality binds a document instead of a PostgreSQL array", async () => {
  connect();
  const clause = Eq("body", sensitiveValue([1, 2]), undefined, "jsonb");
  expect(await loadRows({ ...jsonKeys, clause })).toEqual([{ id: 7 }]);
  expect(clause.logValues()).toEqual(["***"]);
});

test("zero pool timeouts preserve limits from startup options", async () => {
  const url = new URL("postgres://localhost:5432/" + tdb.getDB());
  url.username = process.env.POSTGRES_USER || "";
  url.password = process.env.POSTGRES_PASSWORD || "";
  url.searchParams.set(
    "options",
    "-c statement_timeout=100 -c lock_timeout=678 -c idle_in_transaction_session_timeout=12345",
  );
  const db = connect({
    connectionString: url.toString(),
    cfg: {
      statement_timeout: 0,
      lock_timeout: 0,
      idle_in_transaction_session_timeout: 0,
    },
    devSchema: { enabled: true, schemaName: "ent_feature" },
  });
  const { rows } = await db
    .getPool()
    .query(
      "SELECT current_setting('statement_timeout') AS timeout, current_setting('lock_timeout') AS lock_timeout, current_setting('idle_in_transaction_session_timeout') AS idle",
    );
  expect(rows).toEqual([
    { timeout: "100ms", lock_timeout: "678ms", idle: "12345ms" },
  ]);
  await expect(db.getPool().query("SELECT pg_sleep(0.25)")).rejects.toThrow(
    /statement timeout/,
  );
});

test("loading log settings leaves the active dev schema and pool intact", async () => {
  const db = connect({
    devSchema: { enabled: true, schemaName: "ent_feature" },
  });
  const url = new URL("postgres://localhost:5432/" + tdb.getDB());
  url.username = process.env.POSTGRES_USER || "";
  url.password = process.env.POSTGRES_PASSWORD || "";
  const oldRuntime = process.env.ENT_RUNTIME;
  try {
    process.env.DB_CONNECTION_STRING = url.toString();
    process.env.ENT_RUNTIME = bun ? "bun" : "node";
    loadConfig(Buffer.from("log: info"));
    tdb.trackRuntimeDB();
    const current = DB.getInstance();
    const { rows } = await current.getPool().query("SELECT source FROM marker");
    expect(rows).toEqual([{ source: "feature" }]);
    expect(current).toBe(db);
  } finally {
    delete process.env.DB_CONNECTION_STRING;
    if (oldRuntime === undefined) {
      delete process.env.ENT_RUNTIME;
    } else {
      process.env.ENT_RUNTIME = oldRuntime;
    }
  }
});

if (driver === "pg") {
  test("reads ordinary pg timestamps as UTC without Luxon and truncates microseconds", async () => {
    const pool = connect().getPool();
    const parse = bun ? undefined : jest.spyOn(DateTime, "fromSQL");
    try {
      const { rows } = await pool.query(`
        SELECT '0099-01-02 03:04:05'::timestamp AS early,
          '1969-12-31 23:59:59.999999'::timestamp AS before_epoch,
          '2024-02-29 00:00:00.1'::timestamp AS tenths,
          '2024-02-29 00:00:00.01'::timestamp AS hundredths,
          '2024-02-29 00:00:00.001'::timestamp AS millis,
          '2024-02-29 00:00:00.000999'::timestamp AS micros,
          NULL::timestamp AS missing
      `);
      expect(rows[0]).toEqual({
        early: new Date("0099-01-02T03:04:05.000Z"),
        before_epoch: new Date(-1),
        tenths: new Date("2024-02-29T00:00:00.100Z"),
        hundredths: new Date("2024-02-29T00:00:00.010Z"),
        millis: new Date("2024-02-29T00:00:00.001Z"),
        micros: new Date("2024-02-29T00:00:00.000Z"),
        missing: null,
      });
      if (parse) {
        expect(parse).not.toHaveBeenCalled();
      }
    } finally {
      parse?.mockRestore();
    }
  });

  test("keeps pg's non-ISO timestamp text on the existing fallback", async () => {
    const { rows } = await connect()
      .getPool()
      .query("SELECT 'infinity'::timestamp AS until");
    expect(rows[0].until.getTime()).toBeNaN();
  });

  test("an explicit pg timestamp parser wins even when identical to the driver default", async () => {
    const types = new TypeOverrides();
    types.setTypeParser(1114, defaultTimestampParser);
    const db = connect({
      db: {
        host: "localhost",
        database: tdb.getDB(),
        user: process.env.POSTGRES_USER,
        password: process.env.POSTGRES_PASSWORD,
        types,
      },
    });
    // pg supports infinite timestamps. Ent's default UTC parser does not.
    const { rows } = await db
      .getPool()
      .query("SELECT 'infinity'::timestamp AS until");
    expect(rows[0].until).toBe(defaultTimestampParser("infinity"));
  });
}

// A built-in contrib extension exercises real, database-local OIDs on every CI
// PostgreSQL service. The package suites also cover PostGIS and pgvector.
test("extension parsers follow result types through writes, aliases and transactions", async () => {
  const setup = tdb.getPostgresClient();
  await setup.query("CREATE EXTENSION citext SCHEMA ent_feature");
  const extensions = [{ name: "citext", installSchema: "ent_feature" }];
  const register = (tag: string) =>
    registerExtensionRuntime({
      name: "citext",
      types: [{ name: "citext", parse: (v) => (v == null ? v : tag + v) }],
    });
  try {
    register("first:");
    const db = connect({ extensions });
    const pool = db.getPool();
    await pool.query("CREATE TABLE public.names (name ent_feature.citext)");
    const { rows } = await pool.exec(
      "INSERT INTO public.names VALUES ($1) RETURNING name AS alias, name::text AS plain",
      ["Ada"],
    );
    expect(rows).toEqual([{ alias: "first:Ada", plain: "Ada" }]);
    const client = await db.getNewClient();
    try {
      await client.query("BEGIN");
      const result = await client.queryAll(
        "SELECT ARRAY[[name, NULL], [name, name]] AS names, NULL::ent_feature.citext AS missing FROM public.names",
      );
      expect(result.rows).toEqual([
        {
          names: [
            ["first:Ada", null],
            ["first:Ada", "first:Ada"],
          ],
          missing: null,
        },
      ]);
      expect(
        (
          await client.query(
            "SELECT name AS duplicate, name::text AS duplicate FROM public.names",
          )
        ).rows,
      ).toEqual([{ duplicate: "Ada" }]);
      const updated = await client.exec(
        "UPDATE public.names SET name = $1 RETURNING name",
        ["Bea"],
      );
      expect(updated.rows).toEqual([{ name: "first:Bea" }]);
    } finally {
      await client.query("ROLLBACK");
      await client.release();
    }
    register("second:");
    expect((await pool.queryAll("SELECT name FROM public.names")).rows).toEqual(
      [{ name: "first:Ada" }],
    );
    const second = connect({ extensions }).getPool();
    expect((await second.query("SELECT name FROM public.names")).rows).toEqual([
      { name: "second:Ada" },
    ]);
  } finally {
    clearExtensionRuntimes();
    await setup.query("DROP TABLE IF EXISTS public.names");
    await setup.query("DROP EXTENSION citext");
  }
});

test("extension parsers decode each result set without reporting a committed batch as failed", async () => {
  const setup = tdb.getPostgresClient();
  await setup.query("CREATE EXTENSION citext SCHEMA ent_feature");
  try {
    await setup.query(
      "CREATE TABLE tally (val int); INSERT INTO tally VALUES (0)",
    );
    registerExtensionRuntime({
      name: "citext",
      types: [{ name: "citext", parse: (v) => v?.toUpperCase() }],
    });
    const db = connect({
      extensions: [{ name: "citext", installSchema: "ent_feature" }],
    });
    const update = "UPDATE tally SET val = val + 1;";
    let failure: unknown;
    try {
      await db.getPool().exec(update + update);
    } catch (error) {
      failure = error;
    }
    expect((await setup.query("SELECT val FROM tally")).rows).toEqual([
      { val: 2 },
    ]);
    expect(failure).toBeUndefined();
    if (driver === "bun") {
      const sql =
        "SELECT 'one'::ent_feature.citext AS v; SELECT 'two'::text AS v;";
      const client = await db.getNewClient();
      try {
        for (const conn of [db.getPool(), client]) {
          const { rows, rowCount } = await conn.queryAll(sql);
          expect(rowCount).toBe(2);
          expect(rows[0][0]).toEqual({ v: "ONE" });
          expect(rows[1][0]).toEqual({ v: "two" });
        }
      } finally {
        await client.release();
      }
    }
  } finally {
    clearExtensionRuntimes();
    await setup.query("DROP TABLE IF EXISTS tally");
    await setup.query("DROP EXTENSION citext");
  }
});
