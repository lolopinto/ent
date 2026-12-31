import * as fs from "fs";
import { load } from "js-yaml";
import { DateTime } from "luxon";
import pg, { Pool, PoolClient, PoolConfig } from "pg";
import { getTransactionState } from "./transaction_context";
import { log } from "./logger";
import { resolveRuntime, type RuntimeOptions } from "./runtime";
import type {
  PostgresDriver,
  RuntimeDBExtension,
  RuntimeDevSchemaConfig,
  RuntimeMode,
} from "./config";
import {
  devSchemaSearchPath,
  isDevSchemaEnabled,
  resolveDevSchema,
} from "./dev_schema";
import { type ExtensionParsers, initializeExtensions, resolveExtensions } from "./extensions";

export interface Database extends PoolConfig {
  database?: string;
  user?: string;
  password?: string;
  host?: string;
  port?: number;
  sslmode?: string;
}

// probably should just be string?
// depends on NODE_ENV values.
export type env = "production" | "test" | "development";
export declare type DBDict = Partial<Record<env, Database>>;
const knownEnvs: readonly env[] = ["production", "development", "test"];

function isEnv(value: string): value is env {
  return knownEnvs.includes(value as env);
}

function isDbDict(v: Database | DBDict): v is DBDict {
  return knownEnvs.some((key) => key in v);
}

interface customPoolConfig extends PoolConfig {
  sslmode?: string;
}

interface BunSQLConfig {
  url?: string;
  hostname?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  max?: number;
  tls?: boolean | Record<string, any>;
  connection?: Record<string, string | number>;
  connectionTimeout?: number;
  idleTimeout?: number;
  maxLifetime?: number;
}

interface BunSQLResult extends Array<QueryResultRow> {
  readonly columns?: readonly { name: string; type: number }[];
  count?: number;
  affectedRows?: number;
}

interface BunSQLClientLike {
  unsafe(query: string, values?: any[]): Promise<BunSQLResult>;
}

interface BunSQLReservedClient extends BunSQLClientLike {
  release(): void | Promise<void>;
}

interface BunSQLPool extends BunSQLClientLike {
  reserve(): Promise<BunSQLReservedClient>;
  close(options?: { timeout?: number }): Promise<void>;
}

type BunSQLConstructor = new (options?: string | BunSQLConfig) => BunSQLPool;

export enum Dialect {
  Postgres = "postgres",
  SQLite = "sqlite",
}

function parseConnectionString(
  str: string,
  args?: clientConfigArgs,
): DatabaseInfo {
  if (str.startsWith("sqlite:///")) {
    let filePath = str.substr(10);

    return {
      dialect: Dialect.SQLite,
      config: {
        connectionString: str,
        ...args?.cfg,
      },
      filePath,
    };
  }

  return {
    dialect: Dialect.Postgres,
    config: {
      ...args?.cfg,
      connectionString: str,
    },
  };
}

interface DatabaseInfo {
  dialect: Dialect;
  config: PoolConfig;
  runtime?: RuntimeMode;
  postgresDriver?: PostgresDriver;
  /// filePath for sqlite
  filePath?: string;
  devSchema?: RuntimeDevSchemaConfig;
  extensions?: RuntimeDBExtension[];
}

interface clientConfigArgs {
  runtime?: RuntimeMode;
  postgresDriver?: PostgresDriver;
  connectionString?: string;
  dbFile?: string;
  db?: Database | DBDict;
  cfg?: PoolConfig;
  devSchema?: RuntimeDevSchemaConfig;
  extensions?: RuntimeDBExtension[];
}
// order
// env variable
// connString in config
// db in Config file (helpful for test vs development)
// database file in yml file
// database/config.yml
function getClientConfig(
  defaults: RuntimeOptions | undefined,
  args?: clientConfigArgs,
): DatabaseInfo | null {
  const { runtime, postgresDriver } = resolveRuntime(args, defaults);

  // if there's a db connection string, use that first
  const str = process.env.DB_CONNECTION_STRING;
  if (str) {
    const info = parseConnectionString(str, args);
    info.runtime = runtime;
    info.postgresDriver = postgresDriver;
    info.devSchema = args?.devSchema;
    info.extensions = args?.extensions;
    return info;
  }

  let file = "config/database.yml";
  if (args) {
    if (args.connectionString) {
      const info = parseConnectionString(args.connectionString, args);
      info.runtime = runtime;
      info.postgresDriver = postgresDriver;
      info.devSchema = args?.devSchema;
      info.extensions = args?.extensions;
      return info;
    }

    if (args.db) {
      let db: Database;
      if (isDbDict(args.db)) {
        const nodeEnv = process.env.NODE_ENV;
        if (!nodeEnv) {
          throw new Error(`process.env.NODE_ENV is undefined`);
        }
        if (!isEnv(nodeEnv)) {
          throw new Error(`unsupported process.env.NODE_ENV value: ${nodeEnv}`);
        }
        const envDB = args.db[nodeEnv];
        if (!envDB) {
          throw new Error(`database config missing for environment ${nodeEnv}`);
        }
        db = envDB;
      } else {
        db = args.db;
      }
      return {
        dialect: Dialect.Postgres,
        config: db,
        runtime,
        postgresDriver,
        devSchema: args?.devSchema,
        extensions: args?.extensions,
      };
    }

    if (args.dbFile) {
      file = args.dbFile;
    }
  }

  if (!fs.existsSync(file)) {
    return null;
  }

  try {
    // TODO support multiple environments in database/config.yaml file.
    // if needed for now, general yaml file should be used
    let data = fs.readFileSync(file, { encoding: "utf8" });
    let yaml = load(data);
    if (yaml && typeof yaml === "object") {
      let cfg: customPoolConfig = yaml;
      return {
        dialect: Dialect.Postgres,
        config: {
          database: cfg.database,
          user: cfg.user,
          password: cfg.password,
          host: cfg.host,
          port: cfg.port,
          ssl: cfg.sslmode == "enable",
          // max, min, etc
          ...cfg,
        },
        runtime,
        postgresDriver,
        devSchema: args?.devSchema,
        extensions: args?.extensions,
      };
    }
    throw new Error(`invalid yaml configuration in file`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("error reading file" + message);
    return null;
  }
}

function getBunSQLConstructor(): BunSQLConstructor {
  const BunRuntime = (
    globalThis as typeof globalThis & {
      Bun?: { SQL?: BunSQLConstructor };
    }
  ).Bun;
  const SQL = BunRuntime?.SQL;
  if (!SQL) {
    throw new Error(`postgresDriver "bun" requires running under Bun`);
  }
  return SQL;
}

function withPgStartupOptions(
  config: PoolConfig,
  searchPath: string | undefined,
) {
  const options = [config.options];
  const url = config.connectionString;
  let connectionString = url;
  // Merge URL and pool options before handing them to either driver. Otherwise
  // pg discards the pool options and Bun discards the URL options.
  if (url && url.includes("?")) {
    const start = url.indexOf("?");
    const end = url.indexOf("#", start);
    const params = new URLSearchParams(
      url.slice(start + 1, end < 0 ? undefined : end),
    );
    if (params.has("options")) {
      options.push(...params.getAll("options"));
      params.delete("options");
      connectionString =
        url.slice(0, start) +
        (params.size ? `?${params}` : "") +
        (end < 0 ? "" : url.slice(end));
    }
  }
  if (searchPath) {
    // PostgreSQL applies -c settings in order. The sanitized dev name
    // always takes precedence over pool and URL options.
    options.push(`-c search_path=${searchPath}`);
  }
  return {
    ...config,
    connectionString,
    options: options.filter(Boolean).join(" "),
  };
}

function createBunSQLConfig(
  config: PoolConfig,
  searchPath: string | undefined,
): BunSQLConfig {
  if (config.query_timeout) {
    throw new Error(
      'postgresDriver "bun" cannot enforce pg query_timeout. Use statement_timeout or postgresDriver "pg".',
    );
  }
  if (config.types) {
    throw new Error('Custom pg type parsers require postgresDriver "pg".');
  }
  const bunConfig: BunSQLConfig = {};
  const connection: Record<string, string | number> = {};
  if (searchPath || config.options) {
    const merged = withPgStartupOptions(config, undefined);
    if (merged.options) {
      connection.options = merged.options;
    }
    // A direct startup parameter also overrides a Bun URL search_path.
    if (searchPath) {
      connection.search_path = searchPath;
    }
    config = merged;
  }
  const cfg = config as Database;

  let url: URL | undefined;
  if (config.connectionString) {
    bunConfig.url = config.connectionString;
    try {
      url = new URL(config.connectionString);
      // Bun can prefer PGDATABASE to the database in a URL. Keep an explicit
      // target authoritative for both validation and application queries.
      if (process.env.PGDATABASE && url.pathname.length > 1) {
        bunConfig.database = decodeURIComponent(url.pathname.slice(1));
      }
    } catch {
      throw new Error("Invalid PostgreSQL database URL");
    }
  } else {
    if (cfg.host) {
      bunConfig.hostname = cfg.host;
    }
    if (cfg.port) {
      bunConfig.port = cfg.port;
    }
    if (cfg.database) {
      bunConfig.database = cfg.database;
    }
    if (cfg.user) {
      bunConfig.username = cfg.user;
    }
    if (cfg.password) {
      bunConfig.password = cfg.password;
    }
  }

  if (typeof config.max === "number") {
    bunConfig.max = config.max;
  }

  if (cfg.sslmode) {
    bunConfig.tls = cfg.sslmode !== "disable";
  } else if (config.ssl !== undefined) {
    bunConfig.tls = config.ssl as boolean | Record<string, any>;
  }

  // Bun connection parameters override URL settings. Match pg by only
  // filling in session values absent from the URL.
  const app = config.application_name ?? config.fallback_application_name;
  if (app !== undefined && !url?.searchParams.has("application_name")) {
    connection.application_name = app;
  }
  for (const key of [
    "statement_timeout",
    "lock_timeout",
    "idle_in_transaction_session_timeout",
  ] as const) {
    const value = config[key];
    // Like pg, omit zero defaults so they cannot reset startup -c settings.
    if (typeof value === "number" && value !== 0 && !url?.searchParams.has(key)) {
      connection[key] = value;
    }
  }
  if (Object.keys(connection).length) {
    bunConfig.connection = connection;
  }
  // Bun pool timeouts are in seconds. PostgreSQL session settings above use ms.
  if (config.connectionTimeoutMillis != null) {
    bunConfig.connectionTimeout = config.connectionTimeoutMillis / 1000;
  }
  if (config.idleTimeoutMillis != null) {
    bunConfig.idleTimeout = config.idleTimeoutMillis / 1000;
  }
  if (config.maxLifetimeSeconds != null) {
    bunConfig.maxLifetime = config.maxLifetimeSeconds;
  }

  return bunConfig;
}

function decodeBunResult(result: BunSQLResult, parsers: ExtensionParsers) {
  if (!result.length) {
    return;
  }
  if (!result.columns) {
    throw new Error("Missing Bun SQL column metadata for extension parsers");
  }
  // Bun returns one property per name. Only the last duplicate is visible.
  const seen = new Set<string>();
  for (let i = result.columns.length - 1; i >= 0; i--) {
    const { name, type } = result.columns[i];
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    const parse = parsers.get(type);
    if (!parse) {
      continue;
    }
    for (const row of result) {
      if (row[name] != null) {
        row[name] = parse(row[name]);
      }
    }
  }
}

function normalizeBunResult(
  result: BunSQLResult,
  parsers?: ExtensionParsers | void,
): QueryResult<QueryResultRow> {
  const rows = Array.isArray(result) ? [...result] : [];
  if (parsers?.size && rows.length) {
    // Bun batches keep the column metadata on each result set. Preserve the
    // nested results and their counts, including empty command results.
    if (rows.every(Array.isArray)) {
      for (const set of rows) {
        decodeBunResult(set, parsers);
      }
    } else {
      decodeBunResult(result, parsers);
    }
  }
  const rowCount =
    typeof result?.count === "number"
      ? result.count
      : typeof result?.affectedRows === "number"
        ? result.affectedRows
        : rows.length;
  return {
    rows,
    rowCount,
  };
}

function isPlainObject(value: any): value is Record<string, any> {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializePostgresArray(values: any[]): string {
  return `{${values.map((entry) => serializePostgresArrayElement(entry)).join(",")}}`;
}

function serializePostgresArrayElement(value: any): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (Array.isArray(value)) {
    return serializePostgresArray(value);
  }

  const str =
    value instanceof Date
      ? value.toISOString()
      : isPlainObject(value)
        ? JSON.stringify(value)
        : String(value);
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function serializeBunValue(value: any): any {
  if (Array.isArray(value)) {
    return serializePostgresArray(value);
  }
  // Bun binds objects directly for prepared JSON and JSONB parameters.
  return value;
}

function serializeBunValues(values?: any[]): any[] | undefined {
  return values?.map((value) => serializeBunValue(value));
}

function createBunQueryable(sql: BunSQLClientLike) {
  let hasColumns = false;
  return {
    async query<R extends QueryResultRow = any>(
      query: string,
      values?: any[],
    ): Promise<QueryResult<R>> {
      const result = await sql.unsafe(query, serializeBunValues(values));
      if (result.columns?.length) {
        hasColumns = true;
      }
      return normalizeBunResult(result) as QueryResult<R>;
    },
    async initialize(extensions: RuntimeDBExtension[]) {
      const parsers = await initializeExtensions(this, extensions);
      if (parsers.size && !hasColumns) {
        throw new Error(
          "Extension parsers require Bun SQL column metadata (Bun 1.4.4 or later) or postgresDriver pg",
        );
      }
      return parsers;
    },
  };
}

export default class DB {
  static instance: DB;
  static dialect: Dialect;
  private static configuredExtensions: RuntimeDBExtension[] = [];
  private static configuredRuntime?: RuntimeOptions;

  private q: Connection;
  private constructor(public db: DatabaseInfo) {
    const devSchemaEnabled = isDevSchemaEnabled(db.devSchema);
    if (devSchemaEnabled && db.dialect === Dialect.SQLite) {
      throw new Error("dev branch schemas are only supported for postgres");
    }
    const resolvedDevSchema = devSchemaEnabled
      ? resolveDevSchema(db.devSchema)
      : { enabled: false };

    if (db.dialect === Dialect.Postgres) {
      const extensions = resolveExtensions(
        db.extensions === undefined ? DB.configuredExtensions : db.extensions,
      );
      db.extensions = extensions;
      const searchPath = devSchemaSearchPath(resolvedDevSchema);
      const postgresDriver = db.postgresDriver ?? "pg";

      const schemaName = resolvedDevSchema.schemaName;

      if (postgresDriver === "bun") {
        const SQL = getBunSQLConstructor();
        const sql = new SQL(
          createBunSQLConfig(db.config, searchPath),
        );
        const queryable = createBunQueryable(sql);
        const readyTasks: Promise<void>[] = [];
        if (resolvedDevSchema.enabled && schemaName) {
          readyTasks.push(
            validateDevSchema(queryable, schemaName).then(() =>
              touchDevSchemaRegistry(
                queryable,
                schemaName,
                resolvedDevSchema.branchName,
              ).catch(() => {}),
            ),
          );
        }
        const ready = Promise.all([
          queryable.initialize(extensions),
          ...readyTasks,
        ]).then(([parsers]) => parsers);
        ready.catch(() => {});
        this.q = new BunPostgres(sql, ready);
      } else {
        if (searchPath || db.config.options) {
          db.config = withPgStartupOptions(db.config, searchPath);
        }
        const types = createPoolTypes();
        const pool = new Pool({
          ...db.config,
          types: withCustomParsers(types, db.config.types),
        });
        const readyTasks: Promise<void>[] = [];
        if (resolvedDevSchema.enabled && schemaName) {
          readyTasks.push(
            validateDevSchema(pool, schemaName).then(() =>
              touchDevSchemaRegistry(
                pool,
                schemaName,
                resolvedDevSchema.branchName,
              ).catch(() => {}),
            ),
          );
        }
        readyTasks.push(
          initializeExtensions(pool, extensions).then((parsers) => {
            for (const [oid, parse] of parsers) {
              types.setTypeParser(oid, parse);
            }
          }),
        );
        const ready =
          readyTasks.length > 0
            ? Promise.all(readyTasks).then(() => undefined)
            : undefined;
        if (ready) {
          ready.catch(() => {});
        }
        this.q = new Postgres(pool, ready);

        pool.on("error", (err) => {
          log("error", err);
        });
      }
    } else {
      this.q = new Sqlite(openSQLite(db.filePath));
    }
  }

  getConnection(): Connection {
    if (getTransactionState()) {
      throw new Error("use getPool() inside withTransactionScope");
    }
    return this.q;
  }

  // TODO rename all these...
  getPool(): Queryer {
    return getTransactionState()?.scope ?? this.q.self();
  }

  // TODO rename
  // expect to release client as needed
  async getNewClient(): Promise<Client> {
    if (getTransactionState()) {
      throw new Error("use getPool() inside withTransactionScope");
    }
    return this.q.newClient();
  }

  getSQLiteClient(): Sqlite {
    if (getTransactionState()) {
      throw new Error("use getPool() inside withTransactionScope");
    }
    if (this.db.dialect == Dialect.Postgres) {
      throw new Error(`can't call getSQLiteClient when dialect is postgres`);
    }
    return this.q as Sqlite;
  }

  // this should be called when the server is shutting down or end of tests.
  async endPool(): Promise<void> {
    return this.q.close();
  }

  emitsExplicitTransactionStatements() {
    const instance = DB.getInstance();
    return instance.q.runInTransaction === undefined;
  }

  // throws if invalid
  static getInstance(): DB {
    if (DB.instance) {
      return DB.instance;
    }

    const clientConfig = getClientConfig(DB.configuredRuntime);
    if (!clientConfig) {
      throw new Error("could not load client config");
    }
    DB.instance = new DB(clientConfig);
    DB.dialect = DB.instance.db.dialect;
    return DB.instance;
  }

  // Expressions can be constructed before the first lazy connection.
  // Reading configuration must never open a pool.
  static getExtensionSchema(name: string): string | undefined {
    const extensions = DB.instance
      ? DB.instance.db.extensions
      : DB.configuredExtensions;
    return extensions?.find((extension) => extension.name === name)?.installSchema;
  }

  static getDialect(): Dialect {
    if (DB.dialect) {
      return DB.dialect;
    }
    // default to postgres
    return Dialect.Postgres;
  }

  // Project declarations can precede both environment setup and a later
  // loadConfig call with the application's connection details.
  static configureProject({
    runtime,
    postgresDriver,
    extensions,
  }: RuntimeOptions & { extensions?: RuntimeDBExtension[] }) {
    DB.configureExtensions(extensions ?? []);
    DB.configuredRuntime =
      runtime === undefined && postgresDriver === undefined
        ? undefined
        : { runtime, postgresDriver };
  }

  static resolveFileRuntime(legacy: RuntimeOptions) {
    return resolveRuntime({}, DB.configuredRuntime ?? legacy);
  }

  static configureExtensions(extensions: RuntimeDBExtension[]) {
    if (DB.instance) {
      throw new Error("Load ent.config.ts before opening the database");
    }
    DB.configuredExtensions = resolveExtensions(extensions);
  }

  static initDB(args?: clientConfigArgs) {
    const config = getClientConfig(DB.configuredRuntime, args);
    if (config) {
      const existing = DB.instance;
      if (existing) {
        void existing.endPool().catch(() => {});
      }
      DB.instance = new DB(config);
      DB.dialect = DB.instance.db.dialect;
    }
  }
}

export const defaultTimestampParser: (value: string) => string =
  pg.types.getTypeParser(pg.types.builtins.TIMESTAMP);

function withCustomParsers(
  defaults: pg.CustomTypesConfig,
  custom: PoolConfig["types"],
): pg.CustomTypesConfig {
  if (!custom) {
    return defaults;
  }
  // A general parser provider owns parsing. pg.TypeOverrides is an overlay.
  // Its public getTypeParser cannot distinguish an explicit default parser
  // from an implicit fallback. Isolate pg's registration lookup here.
  if (!(custom instanceof pg.TypeOverrides)) {
    return custom;
  }
  const overlay = custom as pg.CustomTypesConfig & {
    getOverrides?(format: string): Record<number, unknown>;
    _types?: pg.CustomTypesConfig;
  };
  if (!overlay.getOverrides) {
    return custom;
  }
  const overrides = overlay.getOverrides.bind(overlay);
  const parent = overlay._types;
  const fallback =
    parent && parent !== pg.types
      ? withCustomParsers(defaults, parent)
      : defaults;
  return {
    getTypeParser(oid, format = "text") {
      return overrides(format)[oid] ?? fallback.getTypeParser(oid, format);
    },
  };
}

const pgTimestampPattern =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/;

function parsePgTimestamp(value: string): Date {
  if (pgTimestampPattern.test(value)) {
    // pg omits trailing fractional zeros. Match Luxon's truncation to
    // milliseconds and interpret the timestamp without time zone as UTC.
    const millis = value.slice(20, 23).padEnd(3, "0");
    const iso = `${value.slice(0, 10)}T${value.slice(11, 19)}.${millis}Z`;
    const date = new Date(iso);
    if (Number.isFinite(date.getTime()) && date.toISOString() === iso) {
      return date;
    }
  }
  return DateTime.fromSQL(value + "Z").toJSDate();
}

function createPoolTypes() {
  const types = new pg.TypeOverrides();
  // Preserve pg defaults for the rest of the process. Ent treats timestamps
  // without a timezone as UTC and calendar dates as strings.
  types.setTypeParser(pg.types.builtins.TIMESTAMP, parsePgTimestamp);
  types.setTypeParser(pg.types.builtins.DATE, (val) => val);
  const TEXT_ARRAY_OID = 1009;
  const DATE_ARRAY_OID = 1182;
  const parsers: pg.CustomTypesConfig = types;
  types.setTypeParser(DATE_ARRAY_OID, parsers.getTypeParser(TEXT_ARRAY_OID as any));
  return types;
}

/** Read a PostgreSQL SQLSTATE without replacing the driver's error. */
export function getSQLState(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const { code, errno, syscall } = error as {
    code?: unknown;
    errno?: unknown;
    syscall?: unknown;
  };
  // Network errors such as EPIPE can also have five-character codes.
  if (typeof errno === "number" || syscall !== undefined) {
    return undefined;
  }
  const value = code === "ERR_POSTGRES_SERVER_ERROR" ? errno : code;
  return typeof value === "string" && /^[A-Z0-9]{5}$/.test(value)
    ? value
    : undefined;
}

export interface Queryer {
  query(query: string, values?: any[]): Promise<QueryResult<QueryResultRow>>;
  queryAll(query: string, values?: any[]): Promise<QueryResult<QueryResultRow>>;
  // exec a query with no result
  // e.g. insert in sqlite etc
  // exec has no async/await in sqlite...
  exec(query: string, values?: any[]): Promise<ExecResult>;
}

// if this exists, we don't want to use async/await
// e.g. SQLite
export interface SyncQueryer extends Queryer {
  execSync(query: string, values?: any[]): ExecResult;
  queryAllSync(query: string, values?: any[]): QueryResult<QueryResultRow>;
  querySync(query: string, values?: any[]): QueryResult<QueryResultRow>;
}

export interface Connection extends Queryer {
  self(): Queryer;
  newClient(): Promise<Client>;
  close(): Promise<void>;
  runInTransaction?(cb: () => void | Promise<void>): void | Promise<void>;
}

export interface QueryResultRow {
  [column: string]: any;
}

export interface QueryResult<R extends QueryResultRow = any> {
  rows: R[];
  rowCount: number;
  // postgres fields
  //  command: string;
  //  oid: number;
  //  fields: FieldDef[];
}

interface ExecResult {
  rows: QueryResultRow[];
  rowCount: number;
}

export interface Client extends Queryer {
  release(err?: Error | boolean): void | Promise<void>;
}

export interface SyncClient extends Client, SyncQueryer {
  runInTransaction(cb: () => void): void;
}

// Shared synchronous driver surface. Neither native driver's declaration
// package is required by application code.
interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqliteDatabase {
  readonly inTransaction?: boolean;
  readonly name: string;
  readonly memory: boolean;
  exec(query: string): unknown;
  prepare(query: string): SqliteStatement;
  close(): void;
  transaction(fn: (...params: any[]) => any): SqliteTransaction;
}

interface SqliteStatement {
  readonly reader: boolean;
  readonly paramsCount?: number;
  get(...params: any): QueryResultRow | undefined | null;
  all(...params: any): QueryResultRow[];
  run(...params: any): SqliteRunResult;
}

interface SqliteTransaction {
  (...params: any): void;
}

// Select by the running engine, independent of the codegen launcher target.
// Keep both native modules lazy so PostgreSQL users need neither one.
export function openSQLite(filePath = ""): SqliteDatabase {
  let db: SqliteDatabase;
  if (process.versions.bun) {
    const { Database } = require("bun:sqlite");
    const name = filePath || ":memory:";
    const native = new Database(name, { strict: true });
    db = {
      name,
      memory: name === ":memory:",
      get inTransaction() {
        return native.inTransaction;
      },
      exec: (sql) => native.exec(sql),
      prepare: (sql) => native.prepare(sql),
      transaction: (fn) => native.transaction(fn),
      close: () => native.close(),
    };
  } else {
    db = require("better-sqlite3")(filePath);
  }
  try {
    // Match better-sqlite3's default even when using bun:sqlite.
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA journal_mode = WAL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class Sqlite implements Connection, SyncClient {
  private reserved?: Promise<void>;

  constructor(private readonly handle: SqliteDatabase) {}

  get db(): SqliteDatabase {
    if (this.reserved) {
      throw new Error("SQLite connection is reserved by a transaction scope");
    }
    return this.handle;
  }

  // No await between checking availability and starting the synchronous work.
  // A second scope may take the handle before another waiter resumes.
  async whenAvailable<T>(work: () => T): Promise<T> {
    while (this.reserved) {
      if (getTransactionState()) {
        throw new Error(
          "use the current scope instead of a captured SQLite client",
        );
      }
      await this.reserved;
    }
    return work();
  }

  // Keep one handle even for :memory: databases and connection-local settings.
  // Only the returned client may use it until the asynchronous attempt ends.
  reserveTransaction(readOnly: boolean) {
    return this.whenAvailable(() => {
      const db = this.db;
      if (db.inTransaction) {
        throw new Error("SQLite connection already has an open transaction");
      }
      const timeout = db.prepare("PRAGMA busy_timeout").get()!.timeout;
      const queryOnly = db.prepare("PRAGMA query_only").get()!.query_only;
      let unlock!: () => void;
      const reservation = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      this.reserved = reservation;
      const control = (sql: string) => {
        if (this.reserved !== reservation) {
          throw new Error("SQLite transaction client has been released");
        }
        db.exec(sql);
      };
      const query = async (sql: string, values?: any[]) => {
        // A conflict can automatically roll back before an outstanding
        // rejected promise is observed. Never run the next query in autocommit.
        if (this.reserved !== reservation || db.inTransaction === false) {
          throw new Error("SQLite transaction is no longer active");
        }
        const { statement, params } = this.prepare(sql, values, db);
        if (statement.reader) {
          // Consume all RETURNING rows before committing on either driver.
          const rows = statement.all(params);
          return { rows, rowCount: rows.length };
        }
        if (readOnly) {
          // query_only blocks writes with RETURNING, but permits PRAGMA changes.
          throw new Error("a SQLite snapshot is read-only");
        }
        return { rows: [], rowCount: statement.run(params).changes };
      };
      return {
        queryer: { query, queryAll: query, exec: query },
        begin: () => {
          // A synchronous busy handler can stall the task holding the lock.
          // Let the scope retry asynchronously instead.
          control("PRAGMA busy_timeout = 0");
          if (readOnly) {
            control("PRAGMA query_only = ON");
          }
          control(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
        },
        prepareValidation: async () => control("PRAGMA query_only = ON"),
        commit: () => control("COMMIT"),
        rollback: () => {
          if (db.inTransaction !== false) {
            control("ROLLBACK");
          }
        },
        release: (discard: boolean) => {
          if (this.reserved !== reservation) {
            return;
          }
          try {
            if (discard || db.inTransaction) {
              db.close();
            } else {
              control(`PRAGMA query_only = ${queryOnly}`);
              control(`PRAGMA busy_timeout = ${timeout}`);
            }
          } catch (error) {
            db.close();
            throw error;
          } finally {
            this.reserved = undefined;
            unlock();
          }
        },
      };
    });
  }

  self() {
    return this;
  }

  // returns self
  async newClient() {
    return this;
  }

  async query(
    query: string,
    values?: any[],
  ): Promise<QueryResult<QueryResultRow>> {
    if (this.reserved) {
      return this.whenAvailable(() => this.querySync(query, values));
    }
    return this.querySync(query, values);
  }

  private prepare(query: string, values: any[] = [], db = this.db) {
    const statement = db.prepare(query);
    // bun:sqlite skips arity checking when no values are supplied. Use the
    // compiled statement so quoted '?' characters and comments don't count.
    if (!values.length && statement.paramsCount) {
      throw new RangeError("Too few parameter values were provided");
    }
    // Pass the positional array intact to get, all and run. Spreading it
    // lets a lone nested array or object become a new set of bindings.
    const params = values.map((value) => {
      if (typeof value === "boolean") {
        return Number(value);
      }
      // bun:sqlite otherwise wraps out-of-range values during binding.
      if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value) {
        throw new RangeError("SQLite bigint exceeds the signed 64-bit range");
      }
      return value instanceof Date ? value.toISOString() : value;
    });
    return { statement, params };
  }

  querySync(query: string, values?: any[]): QueryResult<QueryResultRow> {
    const { statement, params } = this.prepare(query, values);
    if (!statement.reader) {
      const result = statement.run(params);
      return { rowCount: result.changes, rows: [] };
    }
    const row = statement.get(params);
    // better-sqlite3 returns undefined and bun:sqlite returns null.
    return row == null
      ? { rowCount: 0, rows: [] }
      : { rowCount: 1, rows: [row] };
  }

  async queryAll(
    query: string,
    values?: any[],
  ): Promise<QueryResult<QueryResultRow>> {
    if (this.reserved) {
      return this.whenAvailable(() => this.queryAllSync(query, values));
    }
    return this.queryAllSync(query, values);
  }

  queryAllSync(query: string, values?: any[]): QueryResult<QueryResultRow> {
    const { statement, params } = this.prepare(query, values);
    const rows = statement.all(params);
    return { rowCount: rows.length, rows };
  }

  async exec(query: string, values?: any[]): Promise<ExecResult> {
    throw new Error(
      `exec shouldn't be called. execSync() should be called instead`,
    );
  }

  execSync(query: string, values?: any[]): ExecResult {
    const { statement, params } = this.prepare(query, values);
    return { rowCount: statement.run(params).changes, rows: [] };
  }

  async close() {
    this.db.close();
  }

  async release(err?: Error | boolean) {}

  runInTransaction(cb: () => void | Promise<void>) {
    const tr = this.db.transaction(() => {
      cb();
    });
    tr();
  }
}

export class Postgres implements Connection {
  private closePromise?: Promise<void>;

  constructor(
    private pool: Pool,
    private ready?: Promise<void>,
  ) {}

  private async ensureReady() {
    if (this.ready) {
      await this.ready;
    }
  }

  self() {
    return this;
  }

  // returns new Pool client
  async newClient() {
    await this.ensureReady();
    // pg-pool removes its idle error listener before calling back. Attach
    // ours in the same turn, before yielding the checked-out client.
    return new Promise<PostgresClient>((resolve, reject) => {
      this.pool.connect((error, client) => {
        if (error || !client) {
          reject(error ?? new Error("couldn't get new client"));
          return;
        }
        resolve(new PostgresClient(client, this.ready));
      });
    });
  }

  async query(
    query: string,
    values?: any[],
  ): Promise<QueryResult<QueryResultRow>> {
    await this.ensureReady();
    const r = await this.pool.query(query, values);
    return r as QueryResult<QueryResultRow>;
  }

  async queryAll(
    query: string,
    values?: any[],
  ): Promise<QueryResult<QueryResultRow>> {
    await this.ensureReady();
    const r = await this.pool.query(query, values);
    return r as QueryResult<QueryResultRow>;
  }

  async exec(query: string, values?: any[]): Promise<ExecResult> {
    await this.ensureReady();
    const r = await this.pool.query(query, values);
    return {
      rowCount: r?.rowCount || 0,
      rows: r?.rows || [],
    };
  }

  async close() {
    if (!this.closePromise) {
      this.closePromise = this.pool.end();
    }
    return this.closePromise;
  }
}

export class PostgresClient implements Client {
  private failure?: Error;
  private readonly onError = (error: Error) => {
    this.failure ??= error;
  };

  constructor(
    private client: PoolClient,
    private ready?: Promise<void>,
  ) {
    client.on("error", this.onError);
  }

  private async runQuery(
    query: string,
    values?: any[],
  ): Promise<QueryResult<QueryResultRow>> {
    if (this.ready) {
      await this.ready;
    }
    // pg rejects active queries itself. An error between statements must
    // also fail the next operation, even if it is the transaction's COMMIT.
    if (this.failure) {
      throw this.failure;
    }
    const r = await this.client.query(query, values);
    return r as QueryResult<QueryResultRow>;
  }

  query(query: string, values?: any[]) {
    return this.runQuery(query, values);
  }

  queryAll(query: string, values?: any[]) {
    return this.runQuery(query, values);
  }

  async exec(query: string, values?: any[]): Promise<ExecResult> {
    const r = await this.runQuery(query, values);
    return {
      rowCount: r?.rowCount || 0,
      rows: r?.rows || [],
    };
  }

  async release(err?: Error | boolean) {
    try {
      this.client.release(err || this.failure);
    } finally {
      this.client.removeListener("error", this.onError);
    }
  }
}

class BunQueryer<T extends BunSQLClientLike> {
  constructor(
    protected sql: T,
    protected ready?: Promise<ExtensionParsers | void>,
  ) {}

  async query(query: string, values?: any[]) {
    const parsers = await this.ready;
    return normalizeBunResult(
      await this.sql.unsafe(query, serializeBunValues(values)),
      parsers,
    );
  }

  queryAll(query: string, values?: any[]) {
    return this.query(query, values);
  }

  exec(query: string, values?: any[]): Promise<ExecResult> {
    return this.query(query, values);
  }
}

export class BunPostgres extends BunQueryer<BunSQLPool> implements Connection {
  private closePromise?: Promise<void>;

  self() {
    return this;
  }

  async newClient() {
    await this.ready;
    const client = await this.sql.reserve();
    return new BunPostgresClient(client, this.ready);
  }

  async close() {
    if (!this.closePromise) {
      this.closePromise = this.sql.close();
    }
    return this.closePromise;
  }
}

export class BunPostgresClient
  extends BunQueryer<BunSQLReservedClient>
  implements Client
{
  async release(err?: Error | boolean) {
    await this.sql.release();
  }
}

interface PostgresQueryable {
  query<R extends QueryResultRow = any>(
    query: string,
    values?: any[],
  ): Promise<QueryResult<R>>;
}

async function validateDevSchema(pool: PostgresQueryable, schemaName: string) {
  const res = await pool.query("SELECT current_schema() = $1 AS ok", [
    schemaName,
  ]);
  if (!res.rows?.[0]?.ok) {
    throw new Error(
      `dev branch schema \"${schemaName}\" does not exist or is not the current schema. Check schema permissions and run migrations.`,
    );
  }
}

async function touchDevSchemaRegistry(
  pool: PostgresQueryable,
  schemaName: string,
  branchName?: string,
) {
  const branch = branchName ?? null;
  try {
    // Avoid DDL at runtime; registry table should be created by auto_schema/prune.
    await pool.query(
      `
      INSERT INTO public.ent_dev_schema_registry (schema_name, branch_name, created_at, last_used_at)
      VALUES ($1, $2, now(), now())
      ON CONFLICT (schema_name)
      DO UPDATE SET last_used_at = now(), branch_name = EXCLUDED.branch_name
      `,
      [schemaName, branch],
    );
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes("ent_dev_schema_registry")
    ) {
      return;
    }
    log("debug", err);
  }
}
