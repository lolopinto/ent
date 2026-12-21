import type { RuntimeDBExtension } from "./core/config";
import { resolveExtensions } from "./core/extensions";

// Whole revisions applied once by the database owner. A branch verifies
// these prerequisites before advancing its own Alembic history.
export interface SharedRevisions {
  ids: string[];
  ownerSchema?: string;
  requires?: Record<string, Record<string, string[]>>;
}

// Importing a config must not initialize the application's database.
export interface EntConfig {
  extensions?: RuntimeDBExtension[];
  sharedRevisions?: SharedRevisions;
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateSharedRevisions(shared: SharedRevisions) {
  if (
    !isRecord(shared) ||
    Object.keys(shared).some(
      (key) => !["ids", "ownerSchema", "requires"].includes(key),
    ) ||
    !Array.isArray(shared.ids) ||
    !shared.ids.length ||
    !shared.ids.every(isName) ||
    new Set(shared.ids).size !== shared.ids.length ||
    (shared.ownerSchema !== undefined && !isName(shared.ownerSchema))
  ) {
    throw new Error(
      "Expected sharedRevisions with distinct ids, an optional ownerSchema and optional requires",
    );
  }
  if (shared.requires === undefined) {
    return;
  }
  if (!isRecord(shared.requires)) {
    throw new Error("sharedRevisions.requires must map schemas to tables");
  }
  for (const [schema, tables] of Object.entries(shared.requires)) {
    if (!isName(schema) || !isRecord(tables) || !Object.keys(tables).length) {
      throw new Error(
        "sharedRevisions.requires needs named schemas and tables",
      );
    }
    for (const [table, columns] of Object.entries(tables)) {
      if (!isName(table) || !Array.isArray(columns) || !columns.every(isName)) {
        throw new Error(
          "sharedRevisions.requires must map tables to lists of column names",
        );
      }
    }
  }
}

export function defineConfig(config: EntConfig): EntConfig {
  if (
    !config ||
    (config.extensions === undefined && config.sharedRevisions === undefined) ||
    (config.extensions !== undefined && !Array.isArray(config.extensions)) ||
    Object.keys(config).some(
      (key) => key !== "extensions" && key !== "sharedRevisions",
    )
  ) {
    throw new Error(
      "ent.config.ts must default-export extensions or sharedRevisions. Keep other settings in ent.yml.",
    );
  }
  if (config.sharedRevisions !== undefined) {
    validateSharedRevisions(config.sharedRevisions);
  }
  return config.extensions
    ? { ...config, extensions: resolveExtensions(config.extensions) }
    : config;
}
