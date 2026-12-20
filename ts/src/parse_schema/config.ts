import * as fs from "fs";
import * as path from "path";
import { defineConfig, type EntConfig } from "../config";

// tsent supplies the application's src/schema directory. Do not walk up
// into another package or load TypeScript files at application runtime.
export function readEntConfig(schemaDir: string): EntConfig | undefined {
  const files = [
    path.resolve(schemaDir, "..", "ent.config.ts"),
    path.resolve(schemaDir, "../..", "ent.config.ts"),
  ].filter((file) => fs.existsSync(file));
  if (files.length > 1) {
    throw new Error("Use only one of src/ent.config.ts and ent.config.ts");
  }
  if (files.length === 0) {
    return undefined;
  }
  return defineConfig(require(files[0]).default);
}
