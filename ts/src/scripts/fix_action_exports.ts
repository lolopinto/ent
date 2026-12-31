import { getClassInfo } from "../tsc/ast";
import { TransformFile, transform } from "../tsc/transform";
import * as ts from "typescript/ast";

class FixActionExports implements TransformFile {
  glob = "src/ent/**/actions/*_action.ts";

  formatGlob = "src/ent/**/actions/*_action.ts";

  traverseChild(
    sourceFile: ts.SourceFile,
    contents: string,
    file: string,
    node: ts.Node,
  ) {
    if (!ts.isClassDeclaration(node)) {
      return { node };
    }
    // only Action classes
    if (!node.name?.text.endsWith("Action")) {
      return { node };
    }

    const modifiers = node.getModifiers();

    const exported = modifiers?.filter(
      (mod) => mod.getText(sourceFile) === "export",
    );
    const defaultExport = modifiers?.filter(
      (mod) => mod.getText(sourceFile) === "default",
    );

    // for now, we're only supporting changing from default -> non-default
    // trivial to support the other way around but don't need it yet
    if (!exported?.length || !defaultExport?.length) {
      return { node };
    }

    let classInfo = getClassInfo(contents, sourceFile, node, {
      hasExport: true,
      hasDefault: false,
    });

    if (!classInfo) {
      // somehow don't have classInfo, bye
      return { node };
    }

    let klassContents = "";
    for (const mm of node.members) {
      klassContents += mm.getFullText(sourceFile);
    }

    return {
      traversed: true,
      rawString: classInfo.wrapClassContents(klassContents),
    };
  }
}

transform(new FixActionExports()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
