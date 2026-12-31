import * as fs from "node:fs";
import * as path from "node:path";
import { moduleSpecifiers, readConfig } from "../tsc/module_resolution";
import { readSource } from "../tsc/source";
import { findEntConfig } from "./config";

// An evaluated schema loses the provenance of constants, patterns and types.
// Start only at the surviving entry points and reject any import that would
// reach the removed file. No project module needs to execute or move.
export async function checkSchemaImports(root: string, removed: string) {
  const dir = path.join(root, "src/schema");
  const target = fs.realpathSync(removed);
  const files = new Set<string>();
  for (const entry of fs.readdirSync(dir)) {
    if (entry.endsWith(".ts") && !entry.startsWith(".")) {
      const file = fs.realpathSync(path.join(dir, entry));
      if (file !== target) {
        files.add(file);
      }
    }
  }
  const config = findEntConfig(dir);
  if (config) {
    files.add(config);
  }
  if (!files.size) {
    return;
  }

  const sdk = await import("typescript/async");
  const ts = await import("typescript/ast");
  await using api = new sdk.API({ cwd: root });
  const options = (await readConfig(api, root))?.options;
  await using resolver = await api.createModuleResolver({
    ...options,
    moduleResolution: sdk.ModuleResolutionKind.Bundler,
    customConditions: ["development", ...(options?.customConditions ?? [])],
    allowJs: true,
  });
  // The Set also deduplicates cycles and includes dependencies added as we go.
  for (const file of files) {
    await using parsed = await api.createSourceFile(
      file,
      readSource(file).contents,
    );
    for (const node of moduleSpecifiers(parsed.sourceFile, ts)) {
      const { resolvedModule } = await resolver.resolveModuleName(
        node.text,
        path.dirname(file),
      );
      if (!resolvedModule || resolvedModule.isExternalLibraryImport) {
        continue;
      }
      const dep = fs.realpathSync(resolvedModule.resolvedFileName);
      if (dep === target) {
        throw new Error(
          `Cannot delete ${path.relative(root, removed)} because ${path.relative(root, file)} imports it. Move shared exports to a separate module first.`,
        );
      }
      if (/\.[cm]?[tj]sx?$/.test(dep)) {
        files.add(dep);
      }
    }
  }
}
