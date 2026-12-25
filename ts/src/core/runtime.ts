import type { PostgresDriver, RuntimeMode } from "./config";

function normalizeRuntimeMode(runtime?: RuntimeMode | string): RuntimeMode {
  switch (runtime) {
    case undefined:
    case "":
    case "node":
      return "node";
    case "bun":
      return "bun";
    default:
      throw new Error(`invalid runtime "${runtime}". valid values: node, bun`);
  }
}

function normalizePostgresDriver(
  driver?: PostgresDriver | string,
): PostgresDriver {
  switch (driver) {
    case undefined:
    case "":
    case "pg":
      return "pg";
    case "bun":
      return "bun";
    default:
      throw new Error(
        `invalid postgresDriver "${driver}". valid values: pg, bun`,
      );
  }
}

export interface RuntimeOptions {
  runtime?: RuntimeMode;
  postgresDriver?: PostgresDriver;
}

// Validate declared targets even if environment variables override them.
export function validateRuntime(config: RuntimeOptions) {
  normalizeRuntimeMode(config.runtime);
  normalizePostgresDriver(config.postgresDriver);
}

// Explicit connection options take precedence over the environment. Project
// declarations are defaults, read when the application opens its pool.
export function resolveRuntime(
  options: RuntimeOptions = {},
  defaults: RuntimeOptions = {},
) {
  return {
    runtime: normalizeRuntimeMode(
      options.runtime ?? process.env.ENT_RUNTIME ?? defaults.runtime,
    ),
    postgresDriver: normalizePostgresDriver(
      options.postgresDriver ??
        process.env.ENT_POSTGRES_DRIVER ??
        defaults.postgresDriver,
    ),
  };
}
