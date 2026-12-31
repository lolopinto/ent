import * as fs from "node:fs";
import * as path from "node:path";
import { applyEdits, type Edit, modify } from "jsonc-parser";
import type { Node, StringLiteralLikeNode } from "typescript/ast";
import type {
  API,
  CompilerOptions,
  ModuleResolver,
  ParsedCommandLine,
} from "typescript/async";
import { readSource } from "../tsc/source";

// Includes declarations for arbitrary extensions, such as icon.d.svg.ts.
const declarationFile = /\.d\.(?:[cm]?ts|([^/\\]+)\.ts)$/;

function slash(file: string) {
  return file.split(path.sep).join("/");
}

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

// Only references that TypeScript erases can point at a declaration with no
// corresponding runtime file. An ordinary import can survive transpilation.
function isErasedReference(
  node: StringLiteralLikeNode,
  ts: typeof import("typescript/ast"),
) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent)) {
    return parent.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
  }
  if (ts.isExportDeclaration(parent)) {
    return parent.isTypeOnly;
  }
  if (ts.isExternalModuleReference(parent)) {
    return (
      ts.isImportEqualsDeclaration(parent.parent) && parent.parent.isTypeOnly
    );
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

function supportsPackageImports(
  options: CompilerOptions,
  { ModuleKind, ModuleResolutionKind }: typeof import("typescript/async"),
) {
  if (options.resolvePackageJsonImports === false) {
    return false;
  }
  if (options.moduleResolution !== undefined) {
    return [
      ModuleResolutionKind.Node16,
      ModuleResolutionKind.NodeNext,
      ModuleResolutionKind.Bundler,
    ].includes(options.moduleResolution);
  }
  return (
    options.module !== undefined &&
    [
      ModuleKind.Node16,
      ModuleKind.Node18,
      ModuleKind.Node20,
      ModuleKind.NodeNext,
      ModuleKind.Preserve,
    ].includes(options.module)
  );
}

interface Migration {
  ts: typeof import("typescript/ast");
  api: API;
  resolver: ModuleResolver;
  fallback: ModuleResolver;
  root: string;
  options: CompilerOptions;
  aliases: Set<string>;
  otherPaths: Set<string>;
  packageImports: string[];
}

async function rewriteFile(
  {
    ts,
    api,
    resolver,
    fallback,
    root,
    options,
    aliases,
    otherPaths,
    packageImports,
  }: Migration,
  file: string,
  source: string,
  relative: boolean,
) {
  await using parsed = await api.createSourceFile(file, source);
  const tree = parsed.sourceFile;
  const specifiers: StringLiteralLikeNode[] = [];
  const edits: Edit[] = [];
  function visit(node: Node) {
    if (ts.isStringLiteralLikeNode(node) && isModuleSpecifier(node, ts)) {
      specifiers.push(node);
      return;
    }
    node.forEachChild(visit);
  }
  visit(tree);
  for (const node of specifiers) {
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
      let target = (await resolver.resolveModuleName(spec, path.dirname(file)))
        .resolvedModule?.resolvedFileName;
      if (!target && !mapped) {
        // Older Ent apps also use src/... without declaring a TS alias.
        target = (
          await fallback.resolveModuleName(
            bare ? path.join(root, spec) : spec,
            path.dirname(file),
          )
        ).resolvedModule?.resolvedFileName;
      }
      const declaration = target?.match(declarationFile);
      if (
        !target ||
        (bare &&
          (!isWithin(root, target) ||
            slash(target).includes("/node_modules/"))) ||
        (declaration && !isErasedReference(node, ts)) ||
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
        continue;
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
        const rel = slash(path.relative(path.dirname(file), target));
        next = declaration?.[1]
          ? rel.replace(declarationFile, ".$1")
          : rel.replace(/(?:\.d)?\.([cm]?)tsx?$/, ".$1js");
        if (!next.startsWith("../")) {
          next = "./" + next;
        }
      }
    } else if (
      !isErasedReference(node, ts) &&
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
  }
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
      !declarationFile.test(file)
    ) {
      yield file;
    }
  }
}

// TypeScript follows imports beyond the files matched by "include". Read the
// proposed sources in memory so even newly fixed NodeNext imports participate.
async function inferRootDir(
  api: API,
  config: ParsedCommandLine,
  src: string,
  changes: Map<string, string>,
) {
  const options = {
    ...config.options,
    // The package imports map cannot be written until we know the emit path.
    paths: { ...config.options.paths, "#src/*": [path.join(src, "*.ts")] },
  };
  const { createFileSystemLayer } = await import("typescript/fs");
  await using snapshot = await api.createSnapshot({
    fileSystem: createFileSystemLayer([...changes]),
    createPrograms: [
      {
        rootFiles: config.fileNames,
        compilerOptions: options,
        options: { projectReferences: config.projectReferences },
      },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  let common: string | undefined;
  for (const file of await program.getSourceFileNames()) {
    if (
      declarationFile.test(file) ||
      (await program.getSourceFileMetadata(file))?.isFromExternalLibrary
    ) {
      continue;
    }
    common ??= path.dirname(file);
    while (!isWithin(common, file)) {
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

async function checkAliasConflicts(
  api: API,
  aliases: Set<string>,
  imports: Record<string, unknown> | undefined,
  options: CompilerOptions,
  tsconfig: string,
) {
  const { ModuleKind, ModuleResolutionKind } = await import("typescript/async");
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
        await using probe = await api.createModuleResolver({
          ...options,
          paths: { [key]: targets },
          // NodeNext forces package lookup even with resolvePackageJsonImports disabled.
          module: ModuleKind.CommonJS,
          moduleResolution: ModuleResolutionKind.Node10,
          resolvePackageJsonImports: false,
        });
        const { resolvedModule: target } = await probe.resolveModuleName(
          alias,
          path.dirname(tsconfig),
        );
        if (!target || declarationFile.test(target.resolvedFileName)) {
          continue;
        }
      }
      throw new Error(
        `Cannot migrate to ${alias}. The tsconfig.json mapping for ${key} can override the compiled package import. Check the mapping or run with --relative.`,
      );
    }
  }
}

async function readConfig(api: API, root: string) {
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

async function configureAlias(
  api: API,
  root: string,
  pkgText: string,
  imports: Record<string, unknown> | undefined,
  changes: Map<string, string>,
  aliases: Set<string>,
  options: ParsedCommandLine,
) {
  const src = path.join(root, "src");
  const tsconfig = path.join(root, "tsconfig.json");
  const { outDir, rootDir, composite } = options.options;
  if (!outDir || !fs.lstatSync(tsconfig).isFile()) {
    throw new Error(
      "Set compilerOptions.outDir in tsconfig.json or run with --relative.",
    );
  }
  await checkAliasConflicts(api, aliases, imports, options.options, tsconfig);
  const sourceRoot =
    rootDir ??
    (composite ? root : await inferRootDir(api, options, src, changes));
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

export async function planImportMigration(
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
  const sdk = await import("typescript/async");
  await using api = new sdk.API({ cwd: root });
  const project = await readConfig(api, root);
  await using resolver = await api.createModuleResolver(project?.options ?? {});
  await using fallback = await api.createModuleResolver({
    moduleResolution: sdk.ModuleResolutionKind.Node16,
  });
  const migration: Migration = {
    ts: await import("typescript/ast"),
    api,
    resolver,
    fallback,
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
  const allowAliases =
    !relative && supportsPackageImports(migration.options, sdk);
  const files = [...sourceFiles(src)];
  const config = path.join(root, "ent.config.ts");
  if (fs.lstatSync(config, { throwIfNoEntry: false })?.isFile()) {
    files.push(config);
  }
  for (const file of files.sort()) {
    const { bom, contents: source } = readSource(file);
    // Bring the existing generated tree along for the first codegen pass.
    // Decorators can import those files before Ent has a chance to replace them.
    const generated =
      slash(path.relative(root, file)).includes("/generated/") ||
      source.slice(0, 512).includes("Generated by github.com/lolopinto/ent");
    const text = await rewriteFile(
      migration,
      file,
      source,
      !allowAliases || generated,
    );
    if (text !== source) {
      changes.set(file, bom + text);
    }
  }

  if (project && migration.aliases.size) {
    pkgText = await configureAlias(
      api,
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

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const changes = await planImportMigration(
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
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
