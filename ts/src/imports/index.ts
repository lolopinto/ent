import { filesForImports, parseWithCompiler, result, traverse } from "./parse";

export interface Options {
  filter?: (file: string, index: number, array: string[]) => boolean;
  justCurrentDir?: boolean;
  ignore?: string | string[] | undefined;
}

export interface PathResult {
  m: Map<string, file[]>;
  // throws if there's more than one class that maps to this
  getInfoForClass(className: string): classResult;
}

interface classResult {
  class: classInfo;
  file: file;
}

export interface ParseInput {
  root: string;
  opts?: Options;
}

export interface importInfo {
  name: string; // name in the file
  importPath: string; // where it's imported from
  defaultImport?: boolean; // default import?
}

export interface classInfo {
  name: string;
  exported: boolean;
  defaultExport: boolean;
}

export interface file {
  path: string; // path to file
  imports: Map<string, importInfo>; // imported things, mapping from name to importInfo
  classes: Map<string, classInfo>; // classInfo
}

// Keep the synchronous Node API for consumers of @snowtop/ent/imports.
// Codegen uses the asynchronous client below on both Node and Bun.
export function parseCustomImports(
  filePath: string,
  inputs: ParseInput[],
): PathResult {
  if (process.versions.bun) {
    throw new Error(
      "Use parseCustomImportsAsync on Bun. TypeScript's synchronous API requires Node.js.",
    );
  }
  const { API } =
    require("typescript/sync") as typeof import("typescript/sync");
  const ts = require("typescript/ast") as typeof import("typescript/ast");
  using api = new API({ cwd: filePath });
  const classes = new Map<string, file[]>();
  for (const name of filesForImports(filePath, inputs)) {
    using parsed = api.createSourceFileFromFile(name);
    traverse(parsed.sourceFile, classes, ts);
  }
  return result(classes);
}

// Bun does not expose the Node pipe handles required by typescript/sync.
export async function parseCustomImportsAsync(
  filePath: string,
  inputs: ParseInput[],
): Promise<PathResult> {
  const { API } = await import("typescript/async");
  await using api = new API({ cwd: filePath });
  return await parseWithCompiler(filePath, inputs, api);
}
