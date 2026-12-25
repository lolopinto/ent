import { defineConfig } from "../config";
import { loadConfig } from "./config";
import DB, { Dialect } from "./db";
import { logEnabled, logIf } from "./logger";
import { MockLogs } from "../testutils/mock_log";

afterEach(async () => {
  delete process.env.DB_CONNECTION_STRING;
  delete process.env.ENT_RUNTIME;
  delete process.env.ENT_POSTGRES_DRIVER;
  if ((DB as any).instance) {
    await DB.getInstance().endPool();
    (DB as any).instance = undefined;
  }
  (DB as any).dialect = undefined;
  DB.configureProject({});
});

describe("postgres", () => {
  test("db connection string", () => {
    const connStr = `postgres://:@localhost/ent_test`;
    loadConfig(Buffer.from(`dbConnectionString: ${connStr}`));
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(connStr);
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("env variable", () => {
    process.env.DB_CONNECTION_STRING = `postgres://:@localhost/ent_test`;
    const ml = new MockLogs();
    ml.mock();
    loadConfig();
    ml.restore();
    expect(ml.errors.length).toEqual(0);
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("env variable + db conn string", () => {
    process.env.DB_CONNECTION_STRING = `postgres://ola:@localhost/tsent_test`;
    const connStr = `postgres://:@localhost/ent_test`;
    loadConfig(Buffer.from(`dbConnectionString: ${connStr}`));

    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(connStr).not.toEqual(process.env.DB_CONNECTION_STRING);
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("db in config file", () => {
    const data = `
  db:
    database: postgres
    host: localhost  
  `;
    loadConfig(Buffer.from(data));
    const db = DB.getInstance();
    expect(db.db.config).toStrictEqual({
      database: Dialect.Postgres,
      host: "localhost",
    });
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("db + conn string in config file", () => {
    const connStr = `postgres://:@localhost/ent_test`;

    const data = `
  dbConnectionString: ${connStr}
  db:
    database: postgres
    host: localhost  
  `;
    loadConfig(Buffer.from(data));
    const db = DB.getInstance();
    expect(db.db.config).toStrictEqual({
      connectionString: connStr,
    });
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("db scoped to env in config file", () => {
    expect(process.env.NODE_ENV).toEqual("test");
    const data = `
  db:
    development:
      database: project_development
      host: localhost
    test:
      database: project_test
      host: localhost
  `;
    loadConfig(Buffer.from(data));
    const db = DB.getInstance();
    expect(db.db.config).toStrictEqual({
      database: "project_test",
      host: "localhost",
    });
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("logger", () => {
    loadConfig(Buffer.from(`log: info`));

    logIf("error", () => {
      throw new Error("error logQuery not set. shouldn't be called");
    });

    logIf("warn", () => {
      throw new Error("warn logQuery not set. shouldn't be called");
    });

    logIf("query", () => {
      throw new Error("query logQuery not set. shouldn't be called");
    });

    logIf("debug", () => {
      throw new Error("debug logQuery not set. shouldn't be called");
    });

    const ml = new MockLogs();
    ml.mock();

    logIf("info", () => {
      return "hallo";
    });
    ml.restore();
    expect(ml.logs.length).toBe(1);
    expect(ml.logs[0]).toBe("hallo");
  });

  test("config object. log only", () => {
    loadConfig({
      log: "info",
    });
    expect(logEnabled("info")).toBe(true);
    expect(logEnabled("error")).toBe(false);
  });

  test("config object. db", () => {
    loadConfig({
      db: {
        development: {
          database: "project_development",
          host: "localhost",
        },
        test: {
          database: "project_test",
          host: "localhost",
        },
      },
    });
    const db = DB.getInstance();
    expect(db.db.config).toStrictEqual({
      database: "project_test",
      host: "localhost",
    });
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("config object. db connection string", () => {
    const connStr = `postgres://:@localhost/ent_test`;

    loadConfig({
      dbConnectionString: connStr,
    });
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(connStr);
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });

  test("config object. runtime and postgres driver", () => {
    const connStr = `postgres://:@localhost/ent_test`;

    loadConfig({
      runtime: "bun",
      postgresDriver: "pg",
      dbConnectionString: connStr,
    });
    const db = DB.getInstance();
    expect(db.db.runtime).toBe("bun");
    expect(db.db.postgresDriver).toBe("pg");
  });

  test("rejects invalid runtime values", () => {
    const connStr = `postgres://:@localhost/ent_test`;
    const ml = new MockLogs();
    ml.mock();
    try {
      expect(() =>
        loadConfig({
          runtime: "deno" as any,
          dbConnectionString: connStr,
        }),
      ).toThrow('invalid runtime "deno". valid values: node, bun');
    } finally {
      ml.restore();
    }
  });

  test("rejects invalid postgres driver values", () => {
    const connStr = `postgres://:@localhost/ent_test`;
    const ml = new MockLogs();
    ml.mock();
    try {
      expect(() =>
        loadConfig(
          Buffer.from(`
dbConnectionString: ${connStr}
postgresDriver: jdbc
`),
        ),
      ).toThrow('invalid postgresDriver "jdbc". valid values: pg, bun');
    } finally {
      ml.restore();
    }
  });

  test("rejects invalid runtime env values", () => {
    process.env.DB_CONNECTION_STRING = `postgres://:@localhost/ent_test`;
    process.env.ENT_RUNTIME = "deno";

    expect(() => loadConfig()).toThrow(
      'invalid runtime "deno". valid values: node, bun',
    );
  });

  test("rejects invalid postgres driver env values", () => {
    process.env.DB_CONNECTION_STRING = `postgres://:@localhost/ent_test`;
    process.env.ENT_POSTGRES_DRIVER = "jdbc";

    expect(() => loadConfig()).toThrow(
      'invalid postgresDriver "jdbc". valid values: pg, bun',
    );
  });

  test("config object. runtime only still initializes db config flow", () => {
    const spy = jest.spyOn(DB, "initDB").mockImplementation(() => {});

    loadConfig({
      runtime: "bun",
      postgresDriver: "bun",
    });

    expect(spy).toHaveBeenCalledWith({
      runtime: "bun",
      postgresDriver: "bun",
      connectionString: undefined,
      dbFile: undefined,
      db: undefined,
      devSchema: undefined,
      extensions: undefined,
    });

    spy.mockRestore();
  });

  test("reinitializing db closes the previous instance", () => {
    loadConfig({
      dbConnectionString: `postgres://:@localhost/ent_test`,
    });
    const first = DB.getInstance();
    const closeSpy = jest.spyOn(first, "endPool").mockResolvedValue(undefined);

    loadConfig({
      dbConnectionString: `postgres://:@localhost/ent_test2`,
    });

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(DB.getInstance()).not.toBe(first);
  });

  test("config object. extensions", () => {
    const connStr = `postgres://postgres:postgres@localhost/postgres`;

    loadConfig({
      dbConnectionString: connStr,
      extensions: [
        {
          // pgvector installs the "vector" extension in Postgres.
          name: "vector",
        },
        {
          name: "postgis",
          installSchema: "public",
        },
      ],
    });
    const db = DB.getInstance();
    expect(db.db.extensions).toEqual([
      {
        name: "postgis",
        provisionedBy: "ent",
        installSchema: "public",
        dropCascade: false,
      },
      {
        name: "vector",
        provisionedBy: "ent",
        dropCascade: false,
      },
    ]);
  });

  test("config object. extensions do not widen the dev schema search path", () => {
    const connStr = `postgres://postgres:postgres@localhost/postgres`;

    loadConfig({
      dbConnectionString: connStr,
      devSchema: {
        enabled: true,
        schemaName: "feature_branch",
        includePublic: false,
      },
      extensions: [
        {
          name: "postgis",
          installSchema: "public",
        },
        {
          name: "vector",
          installSchema: "extensions",
        },
      ],
    });

    const db = DB.getInstance();
    expect(db.db.config.options).toBe("-c search_path=feature_branch");
  });

  test("env variable + config object", () => {
    process.env.DB_CONNECTION_STRING = `postgres://ola:@localhost/tsent_test`;
    const connStr = `postgres://:@localhost/ent_test`;
    loadConfig({
      dbConnectionString: connStr,
    });

    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(connStr).not.toEqual(process.env.DB_CONNECTION_STRING);
    expect(db.db.dialect).toBe(Dialect.Postgres);
  });
});

describe("sqlite", () => {
  test("db connection string", () => {
    const connStr = `sqlite:///`;
    loadConfig(Buffer.from(`dbConnectionString: ${connStr}`));
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(connStr);
    expect(db.db.dialect).toBe(Dialect.SQLite);
  });

  test("env variable", () => {
    process.env.DB_CONNECTION_STRING = `sqlite:///`;
    const ml = new MockLogs();
    ml.mock();
    loadConfig();
    ml.restore();
    expect(ml.errors.length).toEqual(0);
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(db.db.dialect).toBe(Dialect.SQLite);
  });

  test("env variable + db conn string", () => {
    process.env.DB_CONNECTION_STRING = `sqlite:///`;
    const connStr = `sqlite:///bar.db`;
    loadConfig(Buffer.from(`dbConnectionString: ${connStr}`));

    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(connStr).not.toEqual(process.env.DB_CONNECTION_STRING);
    expect(db.db.dialect).toBe(Dialect.SQLite);
  });

  test("config object. log only", () => {
    loadConfig({
      log: "info",
    });
    expect(logEnabled("info")).toBe(true);
    expect(logEnabled("error")).toBe(false);
  });

  test("config object. db connection string", () => {
    const connStr = `sqlite:///foo.db`;

    loadConfig({
      dbConnectionString: connStr,
    });
    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(connStr);
    expect(db.db.dialect).toBe(Dialect.SQLite);
  });

  test("env variable + config object", () => {
    process.env.DB_CONNECTION_STRING = `sqlite:///foo.db`;
    const connStr = `sqlite:///bar.db`;
    loadConfig({
      dbConnectionString: connStr,
    });

    const db = DB.getInstance();
    expect(db.db.config.connectionString).toEqual(
      process.env.DB_CONNECTION_STRING,
    );
    expect(connStr).not.toEqual(process.env.DB_CONNECTION_STRING);
    expect(db.db.dialect).toBe(Dialect.SQLite);
  });
});

test("ent.config.ts selects the runtime and driver at startup", () => {
  process.env.DB_CONNECTION_STRING = "postgres://localhost/test";
  const config = defineConfig({ runtime: "bun", postgresDriver: "pg" });
  expect(DB.instance).toBeUndefined();
  loadConfig(config);
  expect(DB.getInstance().db).toMatchObject({
    runtime: "bun",
    postgresDriver: "pg",
  });
});

test("a later connection inherits shared runtime and extension settings", () => {
  const config = defineConfig({
    runtime: "bun",
    postgresDriver: "pg",
    extensions: [{ name: "vector", installSchema: "shared" }],
  });
  loadConfig(config);
  expect(DB.instance).toBeUndefined();
  expect(DB.getExtensionSchema("vector")).toBe("shared");
  loadConfig({ dbConnectionString: "sqlite:///" });
  expect(DB.getInstance().db.runtime).toBe("bun");
  expect(DB.getInstance().db.postgresDriver).toBe("pg");
});

test("a legacy YAML target cannot replace a shared TypeScript target", () => {
  loadConfig(defineConfig({ runtime: "bun", postgresDriver: "pg" }));
  loadConfig(Buffer.from("runtime: node\npostgresDriver: bun\ndbConnectionString: postgres://localhost/test"));
  expect(DB.getInstance().db).toMatchObject({
    runtime: "bun",
    postgresDriver: "pg",
  });
});

test("environment overrides ent.config.ts while explicit app options win", () => {
  const config = defineConfig({ runtime: "bun", postgresDriver: "bun" });
  loadConfig(config);
  process.env.ENT_RUNTIME = "node";
  process.env.ENT_POSTGRES_DRIVER = "pg";
  process.env.DB_CONNECTION_STRING = "postgres://localhost/test";
  expect(DB.getInstance().db).toMatchObject({
    runtime: "node",
    postgresDriver: "pg",
  });
  loadConfig({ runtime: "bun" });
  expect(DB.getInstance().db.runtime).toBe("bun");
});

test("environment overrides YAML while explicit objects take precedence", () => {
  process.env.ENT_RUNTIME = "bun";
  process.env.ENT_POSTGRES_DRIVER = "pg";
  loadConfig(Buffer.from("runtime: node\npostgresDriver: pg\ndbConnectionString: postgres://localhost/test"));
  expect(DB.getInstance().db.runtime).toBe("bun");
  loadConfig({ runtime: "node", dbConnectionString: "postgres://localhost/test" });
  expect(DB.getInstance().db.runtime).toBe("node");
});

test.each([
  ["runtime", "deno"],
  ["postgresDriver", "jdbc"],
])("rejects invalid YAML %s even under a valid environment override", (key, invalid) => {
  process.env.ENT_RUNTIME = "node";
  process.env.ENT_POSTGRES_DRIVER = "pg";
  const yaml = key + ": " + invalid + "\ndbConnectionString: postgres://localhost/test";
  expect(() => loadConfig(Buffer.from(yaml))).toThrow("invalid " + key);
});
