import * as fs from "node:fs";
import * as path from "node:path";
import { applyEdits, type Edit, modify } from "jsonc-parser";
import ts from "typescript";

function slash(file: string) {
  return file.split(path.sep).join("/");
}

function isModuleSpecifier(node: ts.StringLiteralLike) {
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

function rewriteFile(
  root: string,
  file: string,
  source: string,
  relative: boolean,
) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const edits: Edit[] = [];
  let usesAlias = false;
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && isModuleSpecifier(node)) {
      const spec = node.text;
      let next = spec;
      if (spec.startsWith("@snowtop/ent/")) {
        next = spec.replace(/\/+$/, "");
      } else if (/^(?:src\/|\.\.?(?:\/|$))/.test(spec)) {
        const bare = spec.startsWith("src/");
        // Ask TypeScript to disambiguate a file and a directory with the same
        // name, including explicit trailing slashes and directory barrels.
        const target = ts.resolveModuleName(
          bare ? path.join(root, spec) : spec,
          file,
          { moduleResolution: ts.ModuleResolutionKind.Node10 },
          ts.sys,
        ).resolvedModule?.resolvedFileName;
        if (
          !target ||
          /\.d\.[cm]?ts$/.test(target) ||
          !/\.[cm]?tsx?$/.test(target)
        ) {
          if (bare) {
            throw new Error(
              slash(path.relative(root, file)) +
                ": cannot resolve " +
                spec +
                ". Check the target before migrating.",
            );
          }
          return;
        }
        const local = slash(path.relative(root, target));
        if (
          bare &&
          !relative &&
          local.startsWith("src/") &&
          local.endsWith(".ts")
        ) {
          usesAlias = true;
          next = "#" + local.slice(0, -3);
        } else {
          next = slash(path.relative(path.dirname(file), target)).replace(
            /\.([cm]?)tsx?$/,
            ".$1js",
          );
          if (!next.startsWith("../")) {
            next = "./" + next;
          }
        }
      }
      if (next !== spec) {
        // Edit only the contents, preserving quotes, comments and formatting.
        const offset = node.getStart(tree) + 1;
        edits.push({ offset, length: node.end - 1 - offset, content: next });
      }
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { text: applyEdits(source, edits), usesAlias };
}

function setJSON(text: string, keys: string[], value: unknown) {
  const indent = text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
  return applyEdits(
    text,
    modify(text, keys, value, {
      formattingOptions: {
        insertSpaces: !indent.includes("\t"),
        tabSize: indent.length,
        eol: text.includes("\r\n") ? "\r\n" : "\n",
      },
    }),
  );
}

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (
      entry.isDirectory() &&
      entry.name !== "node_modules" &&
      !entry.name.startsWith(".")
    ) {
      yield* sourceFiles(file);
    } else if (
      entry.isFile() &&
      /\.[cm]?tsx?$/.test(file) &&
      !/\.d\.[cm]?ts$/.test(file)
    ) {
      yield file;
    }
  }
}

function configureAlias(
  root: string,
  pkgText: string,
  imports: Record<string, unknown> | undefined,
  changes: Map<string, string>,
) {
  const src = path.join(root, "src");
  const tsconfig = path.join(root, "tsconfig.json");
  const options = ts.getParsedCommandLineOfConfigFile(
    tsconfig,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(d) {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      },
    },
  );
  if (!options) {
    throw new Error(
      "Cannot read tsconfig.json. Check the config or run with --relative.",
    );
  }
  const [error] = options.errors;
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  }
  // A project including root-level files emits dist/src/... by default.
  // Most Ent projects include only src and emit dist/... instead.
  const { outDir, paths, baseUrl = root, rootDir, composite } = options.options;
  const outsideSrc = options.fileNames.some(
    (file) => !/\.d\.[cm]?ts$/.test(file) && !file.startsWith(src + path.sep),
  );
  const sourceRoot = rootDir ?? (composite || outsideSrc ? root : src);
  if (!outDir || !fs.lstatSync(tsconfig).isFile()) {
    throw new Error(
      "Set compilerOptions.outDir in tsconfig.json or run with --relative.",
    );
  }
  const sourceDir = path.relative(sourceRoot, src);
  if (sourceDir.split(path.sep).includes("..")) {
    throw new Error(
      "src is outside compilerOptions.rootDir. Check rootDir or run with --relative.",
    );
  }
  const output = slash(path.relative(root, path.join(outDir, sourceDir)));
  if (!output || output.startsWith("../") || output === "..") {
    throw new Error(
      "Cannot map #src/* outside this package. Run with --relative.",
    );
  }
  const alias = "#src/*";
  const mapping = {
    development: "./src/*.ts",
    default: "./" + output + "/*.js",
  };
  if (imports?.[alias] === undefined) {
    pkgText = setJSON(pkgText, ["imports", alias], mapping);
  } else if (JSON.stringify(imports[alias]) !== JSON.stringify(mapping)) {
    throw new Error(
      "Conflicting #src/* mapping in package.json. Check the mapping or run with --relative.",
    );
  }
  // Legacy CommonJS module resolution does not read package.json imports.
  const existing = paths?.[alias];
  if (
    existing &&
    (existing.length !== 1 ||
      path.resolve(baseUrl, existing[0]) !== path.join(src, "*"))
  ) {
    throw new Error(
      "Conflicting #src/* mapping in tsconfig.json. Check paths or run with --relative.",
    );
  }
  if (!existing) {
    if (paths && !options.raw.compilerOptions?.paths) {
      throw new Error(
        "Adding #src/* would shadow inherited tsconfig paths. Set paths explicitly or run with --relative.",
      );
    }
    const configText = fs.readFileSync(tsconfig, "utf8");
    let target = slash(path.relative(baseUrl, path.join(src, "*")));
    if (!target.startsWith("../")) {
      target = "./" + target;
    }
    changes.set(
      tsconfig,
      setJSON(configText, ["compilerOptions", "paths", alias], [target]),
    );
  }
  return pkgText;
}

export function planImportMigration(root: string, relative = false) {
  const changes = new Map<string, string>();
  const manifest = path.join(root, "package.json");
  const src = path.join(root, "src");
  if (
    !fs.lstatSync(src, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(
      "Run tsent migrate imports in a project with src/ and package.json",
    );
  }
  const original = fs.readFileSync(manifest, "utf8");
  let pkgText = original;
  const pkg = JSON.parse(pkgText);
  let needsAlias = false;
  const files = [...sourceFiles(src)];
  const config = path.join(root, "ent.config.ts");
  if (fs.lstatSync(config, { throwIfNoEntry: false })?.isFile()) {
    files.push(config);
  }
  for (const file of files.sort()) {
    const source = fs.readFileSync(file, "utf8");
    // Bring the existing generated tree along for the first codegen pass.
    // Decorators can import those files before Ent has a chance to replace them.
    const generated =
      slash(path.relative(root, file)).includes("/generated/") ||
      source.slice(0, 512).includes("Generated by github.com/lolopinto/ent");
    const { text, usesAlias } = rewriteFile(
      root,
      file,
      source,
      relative || generated,
    );
    needsAlias ||= usesAlias;
    if (text !== source) {
      changes.set(file, text);
    }
  }

  if (needsAlias) {
    pkgText = configureAlias(root, pkgText, pkg.imports, changes);
  }

  for (const [name, command] of Object.entries<string>(pkg.scripts ?? {})) {
    // Only replace complete commands. A custom wrapper or flags need review.
    const next = command.replace(
      /(^|&&\s*)(?:(?:npx|bunx)\s+|\.\/node_modules\/\.bin\/)?ent-custom-compiler(?=\s*(?:&&|$))/g,
      "$1tsc",
    );
    if (next !== command) {
      pkgText = setJSON(pkgText, ["scripts", name], next);
    }
  }
  if (pkgText !== original) {
    changes.set(manifest, pkgText);
  }
  return changes;
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const changes = planImportMigration(
    process.cwd(),
    process.argv.includes("--relative"),
  );
  for (const [file, text] of changes) {
    if (!dryRun) {
      fs.writeFileSync(file, text);
    }
    console.log(
      (dryRun ? "Would update " : "Updated ") +
        slash(path.relative(process.cwd(), file)),
    );
  }
  console.log(
    changes.size +
      (changes.size === 1 ? " file" : " files") +
      (dryRun ? " would change" : " changed"),
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
