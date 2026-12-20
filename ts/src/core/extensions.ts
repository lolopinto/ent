import { types as pgTypes } from "pg";
import type { PostgresDriver, RuntimeDBExtension } from "./config";

const TEXT_ARRAY_OID = 1009;

export interface InstalledDBExtension {
  name: string;
  version: string;
  installSchema?: string;
}

export interface ExtensionTypeParser {
  name: string;
  parse(value: string | null): unknown;
}

export interface ExtensionRuntimeHandler {
  name: string;
  types?: ExtensionTypeParser[];
  validate?(
    installed: InstalledDBExtension,
    extension: RuntimeDBExtension,
  ): void | Promise<void>;
}

const runtimeHandlers = new Map<string, ExtensionRuntimeHandler>();
const registeredTypeOIDs = new Set<number>();

interface Queryable {
  query<R extends Record<string, any> = any>(
    query: string,
    values?: any[],
  ): Promise<{ rows: R[] }>;
}

function normalizeProvisionedBy(
  extension: RuntimeDBExtension,
): "ent" | "external" {
  if ("runtimeSchemas" in extension) {
    throw new Error(
      `Remove runtimeSchemas from extension ${extension.name}. Use installSchema and qualify extension SQL.`,
    );
  }
  if (
    extension.provisionedBy === "ent" ||
    extension.provisionedBy === "external"
  ) {
    return extension.provisionedBy;
  }
  if (extension.provisionedBy) {
    throw new Error(
      `invalid provisionedBy ${extension.provisionedBy} for db extension ${extension.name}`,
    );
  }
  return "ent";
}

function normalizeRuntimeHandler(
  handler: ExtensionRuntimeHandler,
): ExtensionRuntimeHandler {
  const typeHandlers = new Map<string, ExtensionTypeParser>();
  for (const typeHandler of handler.types || []) {
    typeHandlers.set(typeHandler.name, typeHandler);
  }
  return {
    ...handler,
    types: [...typeHandlers.values()],
  };
}

function mergeRuntimeHandlers(
  lhs: ExtensionRuntimeHandler,
  rhs: ExtensionRuntimeHandler,
): ExtensionRuntimeHandler {
  const mergedTypes = new Map<string, ExtensionTypeParser>();
  for (const typeHandler of lhs.types || []) {
    mergedTypes.set(typeHandler.name, typeHandler);
  }
  for (const typeHandler of rhs.types || []) {
    mergedTypes.set(typeHandler.name, typeHandler);
  }
  return {
    name: rhs.name,
    types: [...mergedTypes.values()],
    validate: rhs.validate || lhs.validate,
  };
}

function getRegisteredRuntimeHandlers(): ExtensionRuntimeHandler[] {
  return [...runtimeHandlers.values()].sort((lhs, rhs) =>
    lhs.name.localeCompare(rhs.name),
  );
}

export function registerExtensionRuntime(handler: ExtensionRuntimeHandler) {
  const normalized = normalizeRuntimeHandler(handler);
  const existing = runtimeHandlers.get(normalized.name);
  runtimeHandlers.set(
    normalized.name,
    existing ? mergeRuntimeHandlers(existing, normalized) : normalized,
  );
}

export function clearExtensionRuntimes() {
  runtimeHandlers.clear();
  registeredTypeOIDs.clear();
}

export function normalizeExtensions(
  extensions: RuntimeDBExtension[],
): RuntimeDBExtension[] {
  return [...extensions]
    .map((extension) => ({
      ...extension,
      provisionedBy: normalizeProvisionedBy(extension),
      dropCascade: extension.dropCascade === true,
    }))
    .sort((lhs, rhs) => lhs.name.localeCompare(rhs.name));
}

function isExtension(value: unknown): value is RuntimeDBExtension {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Partial<RuntimeDBExtension>;
  return (
    typeof item.name === "string" &&
    item.name.trim().length > 0 &&
    [item.version, item.installSchema].every(
      (v) => v === undefined || (typeof v === "string" && v.trim().length > 0),
    ) &&
    (item.provisionedBy === undefined ||
      item.provisionedBy === "ent" ||
      item.provisionedBy === "external") &&
    (item.dropCascade === undefined || typeof item.dropCascade === "boolean")
  );
}

export function resolveExtensions(
  cfg?: RuntimeDBExtension[],
): RuntimeDBExtension[] {
  if (cfg === undefined) {
    return [];
  }
  if (!Array.isArray(cfg) || !cfg.every(isExtension)) {
    throw new Error("Invalid extension declaration. Check extensions in ent.config.ts.");
  }
  const names = new Set<string>();
  for (const extension of cfg) {
    const name = extension.name.toLowerCase();
    if (names.has(name)) {
      throw new Error('Duplicate db extension "' + extension.name + '"');
    }
    names.add(name);
  }
  return normalizeExtensions(cfg);
}

export interface ExtensionEquality {
  operator: string;
  type: string;
}

// Key by visible relation first. Two tables can use the same column name
// with different types, even within a single join.
type ColumnMap = Map<string, Map<string, ExtensionEquality>>;
export type ExtensionColumns = ReadonlyMap<
  string,
  ReadonlyMap<string, ExtensionEquality>
>;

function quoteIdentifier(name: string) {
  return '"' + name.replace(/"/g, '""') + '"';
}

async function getInstalledExtensions(
  pool: Queryable,
  extensions: RuntimeDBExtension[],
  columns: ColumnMap,
): Promise<Map<string, InstalledDBExtension>> {
  if (extensions.length === 0) {
    return new Map();
  }

  type CatalogRow =
    | {
        extname: string;
        extversion: string;
        install_schema: string;
        table_name: string | null;
        column_name: string | null;
        typname: string | null;
      }
    | {
        extname: null;
        table_name: string;
        column_name: null;
      };
  const res = await pool.query<CatalogRow>(
    `
      SELECT
        extname,
        extversion,
        ns.nspname AS install_schema, col.table_name, col.column_name, col.typname
      FROM pg_catalog.pg_extension ext
      JOIN pg_catalog.pg_namespace ns ON ns.oid = ext.extnamespace
      LEFT JOIN LATERAL (
        SELECT c.relname AS table_name, a.attname AS column_name, t.typname
        FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_type t ON t.oid = d.objid AND t.typnamespace = ns.oid
        JOIN pg_catalog.pg_operator op ON op.oprnamespace = ns.oid
          AND op.oprleft = t.oid AND op.oprright = t.oid AND op.oprname = '='
        JOIN pg_catalog.pg_depend od ON od.objid = op.oid
          AND od.classid = 'pg_catalog.pg_operator'::regclass AND od.deptype = 'e'
          AND od.refclassid = d.refclassid AND od.refobjid = d.refobjid
        JOIN pg_catalog.pg_attribute a ON a.atttypid = t.oid
          AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.deptype = 'e'
          AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.refobjid = ext.oid
          AND c.relkind IN ('r','p','v','m','f') AND pg_catalog.pg_table_is_visible(c.oid)
      ) col ON true
      WHERE extname = ANY($1::text[])
      UNION ALL
      -- Distinguish ordinary tables from relations created after pool startup.
      SELECT NULL, NULL, NULL, c.relname, NULL, NULL
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY(pg_catalog.current_schemas(false))
        AND c.relkind IN ('r','p','v','m','f') AND pg_catalog.pg_table_is_visible(c.oid)
    `,
    [extensions.map((extension) => extension.name)],
  );

  const installed = new Map<string, InstalledDBExtension>();
  for (const row of res.rows) {
    if (row.table_name) {
      const fields =
        columns.get(row.table_name) ?? new Map<string, ExtensionEquality>();
      if (row.column_name && row.typname) {
        const schema = quoteIdentifier(row.install_schema);
        fields.set(row.column_name, {
          operator: `OPERATOR(${schema}.=)`,
          type: `${schema}.${quoteIdentifier(row.typname)}`,
        });
      }
      columns.set(row.table_name, fields);
    }
    if (row.extname === null) {
      continue;
    }
    installed.set(row.extname, {
      name: row.extname,
      version: row.extversion,
      installSchema: row.install_schema,
    });
  }
  return installed;
}

function registerArrayParser(
  arrayOID: number,
  parse: (value: string | null) => unknown,
) {
  if (!arrayOID || registeredTypeOIDs.has(arrayOID)) {
    return;
  }
  const parseTextArray = pgTypes.getTypeParser(TEXT_ARRAY_OID as any);
  pgTypes.setTypeParser(arrayOID as any, (value: string | null) => {
    if (value === null) {
      return null;
    }
    const parsed = parseTextArray(value) as Array<string | null>;
    return parsed.map((entry) => parse(entry));
  });
  registeredTypeOIDs.add(arrayOID);
}

async function initializeRegisteredTypeParsers(
  pool: Queryable,
  configuredExtensions: Map<string, RuntimeDBExtension>,
) {
  const registeredTypes = new Map<
    string,
    { extensionName: string; parse: (value: string | null) => unknown }
  >();

  for (const handler of getRegisteredRuntimeHandlers()) {
    for (const typeHandler of handler.types || []) {
      registeredTypes.set(typeHandler.name, {
        extensionName: handler.name,
        parse: typeHandler.parse,
      });
    }
  }

  if (registeredTypes.size === 0) {
    return;
  }

  const res = await pool.query<{
    oid: number;
    typname: string;
    typarray: number;
  }>(
    `
      SELECT t.oid, t.typname, t.typarray
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_depend d ON d.objid = t.oid
        AND d.classid = 'pg_catalog.pg_type'::regclass AND d.deptype = 'e'
        AND d.refclassid = 'pg_catalog.pg_extension'::regclass
      JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
      JOIN unnest($1::text[], $2::text[]) AS expected(typ, ext)
        ON expected.typ = t.typname AND expected.ext = e.extname
    `,
    [[...registeredTypes.keys()], [...registeredTypes.values()].map((t) => t.extensionName)],
  );

  const rowsByType = new Map(
    res.rows.map((row) => [row.typname, row] as const),
  );

  for (const [typeName, typeHandler] of registeredTypes.entries()) {
    const row = rowsByType.get(typeName);
    if (!row) {
      if (configuredExtensions.has(typeHandler.extensionName)) {
        throw new Error(
          `required pg type "${typeName}" for db extension "${typeHandler.extensionName}" was not found`,
        );
      }
      continue;
    }

    if (!registeredTypeOIDs.has(row.oid)) {
      pgTypes.setTypeParser(row.oid as any, typeHandler.parse);
      registeredTypeOIDs.add(row.oid);
    }
    registerArrayParser(row.typarray, typeHandler.parse);
  }
}

export async function initializeExtensions(
  pool: Queryable,
  extensions: RuntimeDBExtension[],
  postgresDriver: PostgresDriver = "pg",
) {
  const columns: ColumnMap = new Map();
  const normalizedExtensions = normalizeExtensions(extensions);
  const configuredExtensions = new Map(
    normalizedExtensions.map((extension) => [extension.name, extension]),
  );

  const installedExtensions = await getInstalledExtensions(
    pool,
    normalizedExtensions,
    columns,
  );

  for (const extension of normalizedExtensions) {
    const installed = installedExtensions.get(extension.name);
    if (!installed) {
      throw new Error(
        `required db extension "${extension.name}" is not installed`,
      );
    }
    if (extension.version && extension.version !== installed.version) {
      throw new Error(
        `required db extension "${extension.name}" version "${extension.version}" but found "${installed.version}"`,
      );
    }
    if (
      extension.installSchema &&
      extension.installSchema !== installed.installSchema
    ) {
      throw new Error(
        `required db extension "${extension.name}" install schema "${extension.installSchema}" but found "${installed.installSchema}"`,
      );
    }

    const handler = runtimeHandlers.get(extension.name);
    await handler?.validate?.(installed, extension);
  }

  if (postgresDriver === "bun") {
    const unsupportedExtensions = normalizedExtensions
      .filter((extension) => (runtimeHandlers.get(extension.name)?.types || []).length > 0)
      .map((extension) => extension.name);
    if (unsupportedExtensions.length > 0) {
      throw new Error(
        `postgresDriver "bun" does not support extension runtime type parsers for: ${unsupportedExtensions.join(
          ", ",
        )}`,
      );
    }
    return columns;
  }

  await initializeRegisteredTypeParsers(pool, configuredExtensions);
  return columns;
}
