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

// Only references that TypeScript erases can point at a declaration with no
// corresponding runtime file. An ordinary import can survive transpilation.
function isErasedReference(node: ts.StringLiteralLike) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent)) {
    return parent.importClause?.isTypeOnly;
  }
  if (ts.isExportDeclaration(parent)) {
    return parent.isTypeOnly;
  }
  if (ts.isExternalModuleReference(parent)) {
    return parent.parent.isTypeOnly;
  }
  return ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent);
}

function matchesPattern(key: string, spec: string) {
  const [prefix, suffix] = key.split("*");
  return suffix === undefined
    ? spec === key
    : spec.startsWith(prefix) &&
        spec.endsWith(suffix) &&
        spec.length >= prefix.length + suffix.length;
}

function supportsPackageImports(options: ts.CompilerOptions) {
  if (options.resolvePackageJsonImports === false) {
    return false;
  }
  if (options.moduleResolution !== undefined) {
    return [
      ts.ModuleResolutionKind.Node16,
      ts.ModuleResolutionKind.NodeNext,
      ts.ModuleResolutionKind.Bundler,
    ].includes(options.moduleResolution);
  }
  return (
    options.module !== undefined &&
    [
      ts.ModuleKind.Node16,
      ts.ModuleKind.Node18,
      ts.ModuleKind.Node20,
      ts.ModuleKind.NodeNext,
      ts.ModuleKind.Preserve,
    ].includes(options.module)
  );
}

interface Migration {
  root: string;
  options: ts.CompilerOptions;
  aliases: Set<string>;
  otherPaths: Set<string>;
  packageImports: string[];
}

function rewriteFile(
  { root, options, aliases, otherPaths, packageImports }: Migration,
  file: string,
  source: string,
  relative: boolean,
) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const edits: Edit[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && isModuleSpecifier(node)) {
      const spec = node.text;
      let next = spec;
      if (spec.startsWith("@snowtop/ent/")) {
        next = spec.replace(/\/+$/, "");
      } else if (/^(?:src\/|\.\.?(?:\/|$))/.test(spec)) {
        const bare = spec.startsWith("src/");
        // Resolve the original import first. A baseUrl or paths entry may
        // intentionally redirect src/config even when src/config.ts exists.
        const mapped =
          bare &&
          Object.keys(options.paths ?? {}).some(
            (key) => key !== "*" && matchesPattern(key, spec),
          );
        let target = ts.resolveModuleName(spec, file, options, ts.sys)
          .resolvedModule?.resolvedFileName;
        if (!target && !mapped) {
          // Older Ent apps also use src/... without declaring a TS alias.
          target = ts.resolveModuleName(
            bare ? path.join(root, spec) : spec,
            file,
            { moduleResolution: ts.ModuleResolutionKind.Node10 },
            ts.sys,
          ).resolvedModule?.resolvedFileName;
        }
        const declaration = target && /\.d\.[cm]?ts$/.test(target);
        if (
          !target ||
          (bare &&
            (!isWithin(root, target) ||
              slash(target).includes("/node_modules/"))) ||
          (declaration && !isErasedReference(node)) ||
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
          !declaration &&
          local.startsWith("src/") &&
          local.endsWith(".ts")
        ) {
          next = "#" + local.slice(0, -3);
          aliases.add(next);
        } else {
          next = slash(path.relative(path.dirname(file), target)).replace(
            /(?:\.d)?\.([cm]?)tsx?$/,
            ".$1js",
          );
          if (!next.startsWith("../")) {
            next = "./" + next;
          }
        }
      } else if (
        !isErasedReference(node) &&
        !packageImports.some((key) => matchesPattern(key, spec))
      ) {
        for (const key of Object.keys(options.paths ?? {})) {
          if (key !== "*" && matchesPattern(key, spec)) {
            otherPaths.add(key);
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
  return applyEdits(source, edits);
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

// TypeScript follows imports beyond the files matched by "include". Read the
// proposed sources in memory so even newly fixed NodeNext imports participate.
function inferRootDir(
  config: ts.ParsedCommandLine,
  src: string,
  changes: Map<string, string>,
) {
  const options = {
    ...config.options,
    // The package imports map cannot be written until we know the emit path.
    paths: { ...config.options.paths, "#src/*": [path.join(src, "*.ts")] },
  };
  const host = ts.createCompilerHost(options);
  host.readFile = (name) =>
    changes.get(path.resolve(name)) ?? ts.sys.readFile(name);
  const program = ts.createProgram({
    rootNames: config.fileNames,
    projectReferences: config.projectReferences,
    options,
    host,
  });
  let common: string | undefined;
  for (const file of program.getSourceFiles()) {
    if (
      file.isDeclarationFile ||
      program.isSourceFileFromExternalLibrary(file)
    ) {
      continue;
    }
    common ??= path.dirname(file.fileName);
    while (!isWithin(common, file.fileName)) {
      const parent = path.dirname(common);
      if (parent === common) {
        throw new Error(
          "Cannot infer rootDir across volumes. Run with --relative.",
        );
      }
      common = parent;
    }
  }
  if (!common) {
    throw new Error("Set compilerOptions.rootDir or run with --relative.");
  }
  return common;
}

function isWithin(dir: string, file: string) {
  const rel = path.relative(dir, file);
  return (
    rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
  );
}

function checkAliasConflicts(
  aliases: Set<string>,
  imports: Record<string, unknown> | undefined,
  options: ts.CompilerOptions,
  tsconfig: string,
) {
  // Only narrower package entries can override the new #src/* entry.
  const packageKeys = Object.keys(imports ?? {}).filter(
    (key) => key.startsWith("#src/") && key !== "#src/*",
  );
  const pathEntries = Object.entries(options.paths ?? {});
  for (const alias of aliases) {
    const packageKey = packageKeys.find((key) => matchesPattern(key, alias));
    if (packageKey) {
      throw new Error(
        `Cannot migrate to ${alias}. The package.json mapping for ${packageKey} can override #src/*. Check the mapping or run with --relative.`,
      );
    }
    for (const [key, targets] of pathEntries) {
      if (!matchesPattern(key, alias)) {
        continue;
      }
      // Bun can follow a broader TS path (e.g. "#*" -> "./*") before
      // package imports. Probe just that path, without package resolution,
      // so harmless fallbacks like "*" -> "./*" remain usable.
      if (!key.startsWith("#src/")) {
        const target = ts.resolveModuleName(
          alias,
          tsconfig,
          {
            ...options,
            paths: { [key]: targets },
            moduleResolution: ts.ModuleResolutionKind.Node10,
            resolvePackageJsonImports: false,
          },
          ts.sys,
        ).resolvedModule;
        if (!target || /\.d\.[cm]?ts$/.test(target.resolvedFileName)) {
          continue;
        }
      }
      throw new Error(
        `Cannot migrate to ${alias}. The tsconfig.json mapping for ${key} can override the compiled package import. Check the mapping or run with --relative.`,
      );
    }
  }
}

function readConfig(root: string) {
  const tsconfig = path.join(root, "tsconfig.json");
  if (!fs.existsSync(tsconfig)) {
    return undefined;
  }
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
      "Cannot read tsconfig.json. Check the configuration before migrating.",
    );
  }
  const [error] = options.errors;
  if (error) {
    throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  }
  return options;
}

function configureAlias(
  root: string,
  pkgText: string,
  imports: Record<string, unknown> | undefined,
  changes: Map<string, string>,
  aliases: Set<string>,
  options: ts.ParsedCommandLine,
) {
  const src = path.join(root, "src");
  const tsconfig = path.join(root, "tsconfig.json");
  const { outDir, rootDir, composite } = options.options;
  if (!outDir || !fs.lstatSync(tsconfig).isFile()) {
    throw new Error(
      "Set compilerOptions.outDir in tsconfig.json or run with --relative.",
    );
  }
  checkAliasConflicts(aliases, imports, options.options, tsconfig);
  const sourceRoot =
    rootDir ?? (composite ? root : inferRootDir(options, src, changes));
  if (!isWithin(sourceRoot, src)) {
    throw new Error(
      "src is outside compilerOptions.rootDir. Check rootDir or run with --relative.",
    );
  }
  const sourceDir = path.relative(sourceRoot, src);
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
  // NodeNext needs an unambiguous root to map package imports back to source
  // before the first build (TS2210). Keep the current output layout explicit.
  if (!rootDir && !composite) {
    changes.set(
      tsconfig,
      setJSON(
        fs.readFileSync(tsconfig, "utf8"),
        ["compilerOptions", "rootDir"],
        slash(path.relative(root, sourceRoot)) || ".",
      ),
    );
  }
  return pkgText;
}

export function planImportMigration(
  root: string,
  relative = false,
  warn: (message: string) => void = console.warn,
) {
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
  const project = readConfig(root);
  const migration: Migration = {
    root,
    options: project?.options ?? {},
    aliases: new Set(),
    otherPaths: new Set(),
    packageImports: Object.keys(pkg.imports ?? {}).filter(
      (key) => pkg.imports[key] != null,
    ),
  };
  // Bun follows tsconfig paths even when executing dist/*.js. A source
  // mapping would load a second copy of entities imported by generated JS.
  const allowAliases = !relative && supportsPackageImports(migration.options);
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
    const text = rewriteFile(
      migration,
      file,
      source,
      !allowAliases || generated,
    );
    if (text !== source) {
      changes.set(file, text);
    }
  }

  if (project && migration.aliases.size) {
    pkgText = configureAlias(
      root,
      pkgText,
      pkg.imports,
      changes,
      migration.aliases,
      project,
    );
  }
  if (migration.otherPaths.size) {
    warn(
      "Warning: tsc leaves these TypeScript path aliases in emitted JavaScript: " +
        [...migration.otherPaths].sort().join(", ") +
        ". Configure runtime resolution or convert those imports before deploying.",
    );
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
