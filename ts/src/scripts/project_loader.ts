import { defineConfig } from "../config";
import { findEntConfig } from "../parse_schema/config";

// Bun loads project files directly. The Node preload
// supplies native import() here because our CommonJS build lowers it to require.
export const projectLoader: {
  load: (file: string) => Promise<any>;
} = {
  load: async (file) => require(file),
};

export async function readProjectConfig(schemaDir: string) {
  const file = findEntConfig(schemaDir);
  return file
    ? defineConfig((await projectLoader.load(file)).default)
    : undefined;
}
