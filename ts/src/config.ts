import type { RuntimeDBExtension } from "./core/config";
import { resolveExtensions } from "./core/extensions";

// Only declarations shared by the schema reader and the application belong
// here. Importing a config must not initialize the application's database.
export interface EntConfig {
  extensions: RuntimeDBExtension[];
}

export function defineConfig(config: EntConfig): EntConfig {
  if (
    !config ||
    !Array.isArray(config.extensions) ||
    Object.keys(config).some((key) => key !== "extensions")
  ) {
    throw new Error(
      "ent.config.ts must default-export { extensions: [...] }. Keep other settings in ent.yml.",
    );
  }
  return { extensions: resolveExtensions(config.extensions) };
}
