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

interface RuntimeOptions {
  runtime?: RuntimeMode;
  postgresDriver?: PostgresDriver;
}

// Validate the file before applying overrides, matching the Go launcher.
// Options passed directly by an application take precedence over the environment.
export function resolveRuntime(
  config: RuntimeOptions = {},
  source: "object" | "yaml" = "object",
) {
  if (source === "yaml") {
    const runtime = normalizeRuntimeMode(config.runtime);
    const postgresDriver = normalizePostgresDriver(config.postgresDriver);
    return {
      runtime: normalizeRuntimeMode(process.env.ENT_RUNTIME ?? runtime),
      postgresDriver: normalizePostgresDriver(
        process.env.ENT_POSTGRES_DRIVER ?? postgresDriver,
      ),
    };
  }
  return {
    runtime: normalizeRuntimeMode(config.runtime ?? process.env.ENT_RUNTIME),
    postgresDriver: normalizePostgresDriver(
      config.postgresDriver ?? process.env.ENT_POSTGRES_DRIVER,
    ),
  };
}
