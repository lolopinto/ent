import type { RuntimeDBExtension } from "./config";

export type ExtensionParsers = Map<number, ExtensionTypeParser["parse"]>;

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

// PostgreSQL chooses the delimiter from the element type. The text[] parser
// assumes commas, which are literal data in some extension types (e.g. PostGIS).
function parseExtensionArray(
  text: string,
  delimiter: string,
  parse: ExtensionTypeParser["parse"],
): unknown[] {
  // Array output can include explicit bounds, e.g. [0:1]={a,b}.
  let i = text.indexOf("{");
  function readArray(): unknown[] {
    const result: unknown[] = [];
    i++;
    while (i < text.length && text[i] !== "}") {
      if (text[i] === "{") {
        result.push(readArray());
      } else {
        const quoted = text[i] === '"';
        if (quoted) {
          i++;
        }
        let value = "";
        while (i < text.length) {
          const c = text[i];
          if (quoted ? c === '"' : c === delimiter || c === "}") {
            break;
          }
          if (c === "\\") {
            i++;
          }
          value += text[i++];
        }
        if (quoted) {
          i++;
        }
        result.push(!quoted && value === "NULL" ? null : parse(value));
      }
      if (text[i] === "}") {
        break;
      }
      if (text[i++] !== delimiter) {
        throw new Error("Invalid PostgreSQL array separator");
      }
    }
    if (text[i++] !== "}") {
      throw new Error("Unterminated PostgreSQL array");
    }
    return result;
  }
  if (i === -1) {
    throw new Error("Invalid PostgreSQL array");
  }
  return readArray();
}

async function discoverExtensionParsers(
  pool: Queryable,
  configuredExtensions: Map<string, RuntimeDBExtension>,
  handlers: ExtensionRuntimeHandler[],
): Promise<ExtensionParsers> {
  const parsers: ExtensionParsers = new Map();
  const registeredTypes = handlers.flatMap((handler) =>
    (handler.types || []).map((type) => ({
      name: type.name,
      parse: type.parse.bind(type),
      extensionName: handler.name,
    })),
  );
  if (!registeredTypes.length) {
    return parsers;
  }

  const res = await pool.query<{
    oid: number;
    typname: string;
    typarray: number;
    typdelim: string;
    extname: string;
  }>(
    `
      SELECT t.oid, t.typname, t.typarray, t.typdelim, e.extname
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_depend d ON d.objid = t.oid
        AND d.classid = 'pg_catalog.pg_type'::regclass AND d.deptype = 'e'
        AND d.refclassid = 'pg_catalog.pg_extension'::regclass
      JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
      JOIN unnest($1::text[], $2::text[]) AS expected(typ, ext)
        ON expected.typ = t.typname AND expected.ext = e.extname
    `,
    [
      registeredTypes.map((t) => t.name),
      registeredTypes.map((t) => t.extensionName),
    ],
  );

  for (const { name, extensionName, parse } of registeredTypes) {
    const row = res.rows.find(
      (t) => t.typname === name && t.extname === extensionName,
    );
    if (!row) {
      if (configuredExtensions.has(extensionName)) {
        throw new Error(
          `required pg type "${name}" for db extension "${extensionName}" was not found`,
        );
      }
      continue;
    }
    parsers.set(row.oid, parse);
    if (row.typarray) {
      parsers.set(row.typarray, (value) =>
        value === null ? null : parseExtensionArray(value, row.typdelim, parse),
      );
    }
  }
  return parsers;
}

export async function initializeExtensions(
  pool: Queryable,
  extensions: RuntimeDBExtension[],
): Promise<ExtensionParsers> {
  // Keep validation and decoding on the same registrations throughout setup.
  const handlers = getRegisteredRuntimeHandlers();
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

    const handler = handlers.find((entry) => entry.name === extension.name);
    await handler?.validate?.(installed, extension);
  }

  return discoverExtensionParsers(pool, configuredExtensions, handlers);
}
