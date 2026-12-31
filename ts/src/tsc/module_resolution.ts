import * as fs from "node:fs";
import * as path from "node:path";
import type { Node, StringLiteralLikeNode } from "typescript/ast";
import type { API, CompilerOptions } from "typescript/async";

function isModuleSpecifier(
  node: StringLiteralLikeNode,
  ts: typeof import("typescript/ast"),
) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
    return parent.moduleSpecifier === node;
  }
  if (ts.isLiteralTypeNode(parent)) {
    return ts.isImportTypeNode(parent.parent);
  }
  if (ts.isExternalModuleReference(parent)) {
    return true;
  }
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) {
    return false;
  }
  const callee = parent.expression;
  return (
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "require" &&
      callee.name.text === "resolve")
  );
}

export function moduleSpecifiers(
  tree: Node,
  ts: typeof import("typescript/ast"),
) {
  const specifiers: StringLiteralLikeNode[] = [];
  function visit(node: Node) {
    if (ts.isStringLiteralLikeNode(node) && isModuleSpecifier(node, ts)) {
      specifiers.push(node);
      return;
    }
    node.forEachChild(visit);
  }
  visit(tree);
  return specifiers;
}

export async function readConfig(api: API, root: string) {
  const tsconfig = path.join(root, "tsconfig.json");
  if (!fs.existsSync(tsconfig)) {
    return undefined;
  }
  const options = await api.parseConfigFile(tsconfig);
  const [error] = options.errors;
  if (error) {
    throw new Error(error.text);
  }
  // TS 7 reads legacy baseUrl but no longer uses it in the resolver. Expand
  // paths against the original base before adding the implicit fallback.
  const { baseUrl, paths } = options.options as CompilerOptions & {
    baseUrl?: string;
  };
  if (baseUrl) {
    const resolved: Record<string, string[]> = {};
    for (const [key, targets] of Object.entries(paths ?? {})) {
      // A trailing slash selects a directory even when a sibling .ts file exists.
      resolved[key] = targets.map((target) =>
        path.isAbsolute(target) ? target : path.join(baseUrl, target),
      );
    }
    // A matching paths entry suppresses baseUrl lookup, even if none of its
    // targets exist. Only supply the implicit wildcard when one is absent.
    resolved["*"] ??= [path.join(baseUrl, "*")];
    return { ...options, options: { ...options.options, paths: resolved } };
  }
  return options;
}
