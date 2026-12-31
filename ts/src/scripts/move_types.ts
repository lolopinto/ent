import { TransformFile, transform } from "../tsc/transform";
import { getImportInfo, transformRelative, transformImport } from "../tsc/ast";
import * as ts from "typescript/ast";
import path from "path";

class GatherExportsInGeneratedTypes implements TransformFile {
  glob = "src/ent/generated/types.ts";
  readonly names = new Set<string>();
  traverseChild(
    sourceFile: ts.SourceFile,
    contents: string,
    file: string,
    node: ts.Node,
  ) {
    const modifiers = ts.canHaveModifiers(node)
      ? node.getModifiers()
      : undefined;

    const exported = modifiers?.filter(
      (mod) => mod.getText(sourceFile) === "export",
    );

    if (exported?.length) {
      if (
        ts.isEnumDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        this.names.add(node.name.text);
      }

      if (ts.isFunctionDeclaration(node) && node.name?.text) {
        this.names.add(node.name.text);
      }
    }
    return { node };
  }
}

class TransformImports implements TransformFile {
  glob = "src/**/*.ts";

  formatGlob = "src/**/*.ts";

  private readonly cwd = process.cwd();

  constructor(private readonly impsToMove: ReadonlySet<string>) {}

  private getSrcPath(file: string, text: string) {
    if (/^#?src\//.test(text)) {
      return text.replace(/^#/, "");
    }
    const dir = path.dirname(path.join(this.cwd, file));
    const fullPath = path.join(dir, text);
    return path.relative(this.cwd, fullPath);
  }

  traverseChild(
    sourceFile: ts.SourceFile,
    contents: string,
    file: string,
    node: ts.Node,
  ) {
    if (!ts.isImportDeclaration(node)) {
      return { node };
    }

    const impInfo = getImportInfo(node, sourceFile);
    if (!impInfo) {
      return { node };
    }
    const text = node.moduleSpecifier.getText(sourceFile).slice(1, -1);
    const pathToWrite = transformRelative(file, "src/ent/generated/types.js");
    const srcPath = this.getSrcPath(file, text);
    // nothing to do here
    if (
      !srcPath.startsWith("src/ent/") ||
      srcPath.replace(/\.js$/, "") === "src/ent/generated/types"
    ) {
      return { node };
    }

    // let's see if we can simplify
    let seenImports: string[] = [];
    for (let imp of impInfo.imports) {
      imp = imp.trim();
      if (this.impsToMove.has(imp)) {
        seenImports.push(imp);
      }
    }

    if (!seenImports.length) {
      return { node };
    }

    let imports: Map<string, string[]> = new Map([[pathToWrite, seenImports]]);

    return {
      rawString: transformImport(contents, node, sourceFile, {
        removeImports: seenImports,
        transformPath: text,
      }),
      traversed: true,
      imports, // new imports to add
      allowSeenImportsAdded: true,
    };
  }
}

const exportsInTypes = new GatherExportsInGeneratedTypes();
transform(exportsInTypes, new TransformImports(exportsInTypes.names)).catch(
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
