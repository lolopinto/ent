import { defineConfig } from "../config";
import { findEntConfig, readEntConfig } from "../parse_schema/config";

// The CLI normally runs under ts-node, SWC or Bun. The Node ESM preload
// supplies native import() here because our CommonJS build lowers it to require.
export const projectLoader: {
  load: (file: string) => Promise<any>;
  preload?: string;
} = {
  load: async (file) => require(file),
};

export async function readProjectConfig(schemaDir: string) {
  if (!projectLoader.preload) {
    return readEntConfig(schemaDir);
  }
  const file = findEntConfig(schemaDir);
  return file ? defineConfig((await projectLoader.load(file)).default) : undefined;
}
