import * as fs from "fs";
import * as path from "path";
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

// Resolve relative to the application package. A Git root may contain several
// independent backends, and deployment images often have no Git checkout.
function extensionFile(): string | undefined {
  let dir = process.cwd();
  while (true) {
    const file = path.join(dir, "src", "schema", ".ent", "extensions.json");
    if (fs.existsSync(file)) {
      return file;
    }
    const parent = path.dirname(dir);
    if (
      parent === dir ||
      fs.existsSync(path.join(dir, "package.json")) ||
      fs.existsSync(path.join(dir, ".git"))
    ) {
      return undefined;
    }
    dir = parent;
  }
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
  // Explicit configuration is a complete replacement, including an empty list.
  if (cfg !== undefined) {
    return normalizeExtensions(cfg);
  }
  const file = extensionFile();
  if (!file) {
    return [];
  }
  const invalid = new Error(
    `Invalid extension metadata at ${file}. Run tsent codegen to regenerate it.`,
  );
  const raw = fs.readFileSync(file, "utf8");
  let extensions: unknown;
  try {
    extensions = JSON.parse(raw)?.extensions;
  } catch {
    throw invalid;
  }
  if (
    !Array.isArray(extensions) ||
    !extensions.every(isExtension) ||
    new Set(extensions.map((ext) => ext.name.toLowerCase())).size !==
      extensions.length
  ) {
    throw invalid;
  }
  return normalizeExtensions(extensions);
}

async function getInstalledExtensions(
  pool: Queryable,
  extensions: RuntimeDBExtension[],
): Promise<Map<string, InstalledDBExtension>> {
  if (extensions.length === 0) {
    return new Map();
  }

  const res = await pool.query<{
    extname: string;
    extversion: string;
    install_schema: string;
  }>(
    `
      SELECT
        extname,
        extversion,
        ns.nspname AS install_schema
      FROM pg_catalog.pg_extension ext
      JOIN pg_catalog.pg_namespace ns ON ns.oid = ext.extnamespace
      WHERE extname = ANY($1::text[])
    `,
    [extensions.map((extension) => extension.name)],
  );

  const installed = new Map<string, InstalledDBExtension>();
  for (const row of res.rows) {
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
  const normalizedExtensions = normalizeExtensions(extensions);
  const configuredExtensions = new Map(
    normalizedExtensions.map((extension) => [extension.name, extension]),
  );

  const installedExtensions = await getInstalledExtensions(
    pool,
    normalizedExtensions,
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
    return;
  }

  await initializeRegisteredTypeParsers(pool, configuredExtensions);
}
