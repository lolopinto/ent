import * as glob from "glob";
import * as path from "node:path";
import type { SourceFile } from "typescript/ast";
import type { API } from "typescript/async";
import type { file, Options, ParseInput, PathResult } from "./index";

function getFiles(filePath: string, opts?: Options): string[] {
  if (!path.isAbsolute(filePath)) {
    throw new Error("absolute file path required");
  }
  let pattern = `${filePath}/**/*.ts`;
  if (opts?.justCurrentDir) {
    pattern = `${filePath}/**.ts`;
  }
  let files = glob.sync(pattern, {
    ignore: opts?.ignore,
  });
  if (opts?.filter) {
    files = files.filter(opts.filter);
  }
  return files;
}

export function filesForImports(filePath: string, inputs: ParseInput[]) {
  const roots = inputs.length ? inputs : [{ root: filePath }];
  return roots.flatMap(({ root, opts }) => getFiles(root, opts));
}

export async function parseWithCompiler(
  filePath: string,
  inputs: ParseInput[],
  api: API,
): Promise<PathResult> {
  const ts = await import("typescript/ast");
  const classes = new Map<string, file[]>();
  for (const name of filesForImports(filePath, inputs)) {
    await using parsed = await api.createSourceFileFromFile(name);
    traverse(parsed.sourceFile, classes, ts);
  }
  return result(classes);
}

export function result(classMap: Map<string, file[]>): PathResult {
  return {
    m: classMap,
    getInfoForClass: (className: string) => {
      let files = classMap.get(className);
      if (files?.length !== 1) {
        throw new Error(
          `expected 1 class with name ${className}, got ${
            files?.length || 0
          } classes instead`,
        );
      }
      let f = files[0];
      let info = f.classes.get(className);
      if (!info) {
        throw new Error(
          `expected to find info for class ${className} in file ${f.path}`,
        );
      }
      return {
        class: info,
        file: f,
      };
    },
  };
}

export function traverse(
  sourceFile: SourceFile,
  classMap: Map<string, file[]>,
  ts: typeof import("typescript/ast"),
) {
  const f: file = {
    path: sourceFile.fileName,
    imports: new Map(),
    classes: new Map(),
  };
  for (const node of sourceFile.statements) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const importPath = node.moduleSpecifier.text;
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const name = element.name.text;
          f.imports.set(name, { name, importPath });
        }
      } else if (!bindings && clause?.name) {
        const name = clause.name.text;
        f.imports.set(name, { name, importPath, defaultImport: true });
      }
    }
    if (ts.isClassDeclaration(node) && node.name) {
      const name = node.name.text;
      const modifiers = node.getModifiers() ?? [];
      f.classes.set(name, {
        name,
        exported: modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
        defaultExport: modifiers.some(
          (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
        ),
      });
      const files = classMap.get(name) ?? [];
      files.push(f);
      classMap.set(name, files);
    }
  }
}
