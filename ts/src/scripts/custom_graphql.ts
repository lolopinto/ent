import * as glob from "glob";
import * as path from "path";
import * as fs from "fs";
import * as ts from "typescript/ast";
import { API } from "typescript/async";
import { pathToFileURL } from "url";
import {
  // can use the local interfaces since it's just the API we're getting from here
  ProcessedField,
  ProcessedCustomField,
  addCustomType,
  captureScalarInfo,
  CustomObject,
  CustomQuery,
  CustomField,
  knownAllowedNames,
  isCustomType,
  CustomFieldType,
} from "../graphql/graphql";
import type {
  CustomFieldTypeInput,
  CustomGraphQLInput,
  GQLCapture,
} from "../graphql/graphql";
import * as readline from "readline";
import type { file } from "../imports";
import { parseWithCompiler } from "../imports/parse";
import { exit } from "process";
import { Data } from "../core/base";
import { spawn } from "child_process";
import { GRAPHQL_PATH } from "../core/const";
import { projectLoader } from "./project_loader";
import { writeJSONToStdout } from "./stdout";
const { parseArgs } = require("./parse_args");

// need to use the GQLCapture from the package so that when we call GQLCapture.enable()
// we're affecting the local paths as opposed to a different instance
// life is hard
const MODULE_PATH = GRAPHQL_PATH;

function isBunRuntime() {
  return process.env.ENT_RUNTIME === "bun" || (process.versions as any).bun;
}

async function parseJSONC(
  api: API,
  fileName: string,
  text: string,
): Promise<CustomGraphQLInput> {
  const { config, error } = await api.parseConfigFileTextToJson(fileName, text);
  if (error) {
    throw new Error(error.text);
  }
  return config as CustomGraphQLInput;
}

async function readInputs(): Promise<{
  nodes: string[];
  nodesMap: Map<string, boolean>;
}> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      //  output: process.stdout,
      terminal: false,
    });
    let nodes: string[] = [];
    let nodesMap: Map<string, boolean> = new Map();
    rl.on("line", function (line: string) {
      nodes.push(line);
      nodesMap.set(line, true);
    });

    rl.on("close", function () {
      return resolve({ nodes, nodesMap });
    });
  });
}

function processCustomObjects(
  l: NonNullable<CustomGraphQLInput["inputs"]>,
  gqlCapture: typeof GQLCapture,
  m: Map<string, CustomObject>,
) {
  for (const input of l) {
    m.set(input.name, {
      nodeName: input.graphQLName || input.name,
      className: input.name,
    });
    if (input.fields) {
      processCustomFields(input.fields, gqlCapture, input.name);
    }
  }
}

function transformArgs(
  f: NonNullable<CustomGraphQLInput["queries"]>[0],
  gqlCapture: typeof GQLCapture,
) {
  return (f.args || []).map((v: any) => {
    const ret = {
      ...v,
    };
    // duplicated from getType in graphql.ts
    if (isCustomType(ret.type)) {
      ret.type = v.type.type;
      addCustomType(v.type, gqlCapture);
    }
    // scalar types not supported for now
    ret.tsType = knownAllowedNames.get(v.type);
    return ret;
  });
}

function transformFieldTypeInput(input: CustomFieldTypeInput): CustomFieldType {
  switch (input) {
    case "ACCESSOR":
      return CustomFieldType.Accessor;
    case "ASYNC_FUNCTION":
      return CustomFieldType.AsyncFunction;
    case "FUNCTION":
      return CustomFieldType.Function;
    case "FIELD":
      return CustomFieldType.Field;
  }
}

function transformResultType(f: NonNullable<CustomGraphQLInput["queries"]>[0]) {
  return f.resultType
    ? [
        {
          name: "",
          type: f.resultType,
          tsType: knownAllowedNames.get(f.resultType),
          list: f.list,
          connection: f.connection,
          nullable: f.nullable,
        },
      ]
    : [];
}

function processTopLevel(
  l: NonNullable<CustomGraphQLInput["queries"]>,
  l2: CustomQuery[],
  gqlCapture: typeof GQLCapture,
) {
  for (const custom of l) {
    l2.push({
      nodeName: custom.class ?? "",
      functionName: custom.functionName || custom.name || "",
      gqlName: custom.graphQLName || custom.name || "",
      edgeName: custom.edgeName,
      fieldType: transformFieldTypeInput(custom.fieldType),
      args: transformArgs(custom, gqlCapture),
      results: transformResultType(custom),
      description: custom.description,
      extraImports: custom.extraImports,
      functionContents: custom.functionContents,
    });
  }
}

function processCustomTypes(
  m: NonNullable<CustomGraphQLInput["customTypes"]>,
  gqlCapture: typeof GQLCapture,
) {
  for (const k in m) {
    addCustomType(m[k], gqlCapture);
  }
}

function processCustomFields(
  fields: NonNullable<CustomGraphQLInput["fields"]>[string],
  gqlCapture: typeof GQLCapture,
  nodeName: string,
) {
  const m = gqlCapture.getCustomFields();
  let results: CustomField[] = [];
  for (const f of fields) {
    results.push({
      nodeName: nodeName,
      gqlName: f.graphQLName || f.name || "",
      functionName: f.functionName || f.name || "",
      fieldType: transformFieldTypeInput(f.fieldType),
      args: transformArgs(f, gqlCapture),
      results: transformResultType(f),
      description: f.description,
    });
  }
  m.set(nodeName, results);
}

async function captureDynamic(
  api: API,
  filePath: string,
  gqlCapture: typeof GQLCapture,
) {
  if (!filePath) {
    return;
  }
  const text = await new Promise<string>((resolve, reject) => {
    const args = ["--conditions=development"];
    if (!isBunRuntime()) {
      args.push("--import", require.resolve("./register_tsx.mjs"));
    }
    const r = spawn(process.execPath, [...args, filePath]);

    r.on("error", reject);
    const datas: string[] = [];
    r.stdout.on("data", (data) => {
      datas.push(data.toString());
    });

    r.stderr.on("data", (data) => {
      reject(new Error(data.toString()));
    });

    r.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`error code ${code} on dynamic path`));
        return;
      }

      resolve(datas.join(""));
    });
  });
  await processJSON(gqlCapture, await parseJSONC(api, filePath, text));
}

async function processJSON(
  gqlCapture: typeof GQLCapture,
  json: CustomGraphQLInput,
) {
  if (json.fields) {
    for (const k in json.fields) {
      processCustomFields(json.fields[k], gqlCapture, k);
    }
  }
  if (json.inputs) {
    processCustomObjects(
      json.inputs,
      gqlCapture,
      gqlCapture.getCustomInputObjects(),
    );
  }
  if (json.objects) {
    processCustomObjects(
      json.objects,
      gqlCapture,
      gqlCapture.getCustomObjects(),
    );
  }
  if (json.args) {
    processCustomObjects(json.args, gqlCapture, gqlCapture.getCustomArgs());
  }
  if (json.queries) {
    processTopLevel(json.queries, gqlCapture.getCustomQueries(), gqlCapture);
  }
  if (json.mutations) {
    processTopLevel(
      json.mutations,
      gqlCapture.getCustomMutations(),
      gqlCapture,
    );
  }
  if (json.customTypes) {
    processCustomTypes(json.customTypes, gqlCapture);
  }
}

async function loadGraphQLDecoratorFiles(api: API, filePath: string) {
  // TODO delete all of this eventually

  // TODO configurable paths eventually
  // for now only files that are in the include path of the roots are allowed

  const ignore = [
    "**/generated/**",
    "**/tests/**",
    "**/index.ts",
    "**/internal.ts",
    // ignore test files.
    "**/*.test.ts",
  ];
  const customGraphQLEntFiles = glob.sync(path.join(filePath, "/ent/**/*.ts"), {
    // not in action files since we can't customize payloads (yet?)
    ignore: [...ignore, "**/actions/**"],
  });
  const customGQLResolvers = glob.sync(
    path.join(filePath, "/graphql/resolvers/**/*.ts"),
    {
      ignore: ignore,
    },
  );
  const customGQLMutations = glob.sync(
    path.join(filePath, "/graphql/mutations/**/*.ts"),
    {
      ignore: ignore,
    },
  );
  const files: string[] = [];
  for (const file of customGraphQLEntFiles.concat(
    customGQLResolvers,
    customGQLMutations,
  )) {
    await using parsed = await api.createSourceFileFromFile(file);
    if (fileImportsGraphQLDecorators(parsed.sourceFile)) {
      files.push(file);
    }
  }

  await requireFiles(files);
}

async function captureCustom(
  api: API,
  filePath: string,
  filesCsv: string | undefined,
  jsonPath: string | undefined,
  gqlCapture: typeof GQLCapture,
) {
  if (jsonPath !== undefined) {
    const json = await parseJSONC(
      api,
      jsonPath,
      fs.readFileSync(jsonPath, {
        encoding: "utf8",
      }),
    );

    await processJSON(gqlCapture, json);
    await loadGraphQLDecoratorFiles(api, filePath);

    return;
  }
  if (filesCsv !== undefined) {
    let files = filesCsv.split(",");
    for (let i = 0; i < files.length; i++) {
      // TODO fix. we have "src" in the path we get here
      files[i] = path.join(filePath, "..", files[i]);
    }

    await requireFiles(files);
    return;
  }

  await loadGraphQLDecoratorFiles(api, filePath);
}

const customGraphQLDecoratorImports = new Set([
  "gqlArgType",
  "gqlField",
  "gqlInputObjectType",
  "gqlInterfaceType",
  "gqlMutation",
  "gqlObjectType",
  "gqlQuery",
  "gqlUnionType",
]);

const decoratorModules = new Set([
  GRAPHQL_PATH,
  GRAPHQL_PATH + "/index",
  GRAPHQL_PATH + "/index.js",
  GRAPHQL_PATH + "/graphql",
  GRAPHQL_PATH + "/graphql.js",
]);

function fileImportsGraphQLDecorators(sourceFile: ts.SourceFile) {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }

    const moduleSpecifier = statement.moduleSpecifier;
    if (
      !ts.isStringLiteral(moduleSpecifier) ||
      !decoratorModules.has(moduleSpecifier.text)
    ) {
      continue;
    }

    if (statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      continue;
    }

    const namedBindings = statement.importClause?.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      continue;
    }

    for (const importSpecifier of namedBindings.elements) {
      if (importSpecifier.isTypeOnly) {
        continue;
      }
      const importedName =
        importSpecifier.propertyName?.text ?? importSpecifier.name.text;
      if (customGraphQLDecoratorImports.has(importedName)) {
        return true;
      }
    }
  }

  return false;
}

async function requireFiles(files: string[]) {
  for (const file of files) {
    if (!fs.existsSync(file)) {
      throw new Error(`file ${file} doesn't exist`);
    }
    try {
      if (isBunRuntime()) {
        await import(pathToFileURL(file).href);
      } else {
        await projectLoader.load(file);
      }
    } catch (e) {
      throw new Error(`${(e as Error).message} loading ${file}`);
    }
  }
}

// filePath is path-to-src
async function parseImports(api: API, filePath: string) {
  return parseWithCompiler(
    filePath,
    [
      {
        // graphql files
        root: path.join(filePath, "graphql"),
        opts: {
          ignore: ["**/generated/**", "**/tests/**"],
        },
      },
      {
        // can't just use top level ent files but have to check for all (non-generated) files
        // in src/ent/* because custom edges (or other things) could have @gqlField etc
        // and then have to look for these imports etc
        root: path.join(filePath, "ent"),
        opts: {
          // not in action files since we can't customize payloads (yet?)
          ignore: ["**/generated/**", "**/tests/**", "**/actions/**"],
        },
      },
    ],
    api,
  );
}

// Match tsimport.runtimePath before handing the path to a loader. In
// particular, tsx can choose slug/index.ts over a sibling slug.ts.
function scalarModule(src: string, spec: string) {
  const local = /^#?src\//.test(spec)
    ? path.resolve(src, spec.replace(/^#?src\//, ""))
    : spec;
  if (!path.isAbsolute(local)) {
    return undefined;
  }
  if (/\.[cm]?[jt]sx?$/.test(spec)) {
    return local;
  }
  const stem = spec.endsWith("/") ? path.join(local, "index") : local;
  for (const candidate of [stem, path.join(stem, "index")]) {
    for (const ext of [".ts", ".tsx", ".js"]) {
      if (fs.statSync(candidate + ext, { throwIfNoEntry: false })?.isFile()) {
        return candidate + ext;
      }
    }
  }
  return stem;
}

function findGraphQLPath(filePath: string): string | undefined {
  while (filePath !== "/") {
    const potentialPath = path.join(filePath, "node_modules");
    if (fs.existsSync(potentialPath)) {
      const graphqlPath = path.join(potentialPath, MODULE_PATH);
      if (fs.existsSync(graphqlPath)) {
        return graphqlPath;
      }
    }
    filePath = path.join(filePath, "..");
  }
  return undefined;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.path) {
    throw new Error("path required");
  }

  options.path = path.resolve(options.path);
  const gqlPath = process.env.GRAPHQL_PATH || findGraphQLPath(options.path);
  if (!gqlPath) {
    throw new Error("could not find graphql path");
  }

  // Source builds resolve the project's decorator imports to this checkout.
  // Installed Node projects use the registry from their package.
  const { GQLCapture: gqlCapture }: { GQLCapture: typeof GQLCapture } =
    process.env.LOCAL_SCRIPT_PATH || isBunRuntime()
      ? require("../graphql/graphql")
      : require(gqlPath);
  if (!gqlCapture) {
    throw new Error("could not find GQLCapture in module");
  }
  gqlCapture.enable(true);

  // known custom types that are not required
  // if not in the schema, will be ignored
  // something like GraphQLUpload gotten via gqlArg({type: gqlFileUpload})
  // these 2 need this because they're added by the schema
  // if this list grows too long, need to build this into golang types and passed here

  // TODO foreign non-scalars eventually
  addCustomType(
    {
      importPath: MODULE_PATH,
      // for go tests...
      // TODO need a flag that only does this for go tests
      // breaks when running locally sometimes...
      secondaryImportPath: "../graphql/scalars/time",
      type: "GraphQLTime",
    },
    gqlCapture,
  );
  addCustomType(
    {
      importPath: MODULE_PATH,
      secondaryImportPath: "../graphql/scalars/date",
      type: "GraphQLDate",
    },
    gqlCapture,
  );
  addCustomType(
    {
      importPath: "graphql-type-json",
      type: "GraphQLJSON",
    },
    gqlCapture,
  );

  await using api = new API({ cwd: process.cwd() });
  const [inputsRead, _, __, imports] = await Promise.all([
    readInputs(),
    captureCustom(
      api,
      options.path,
      options.files,
      options.json_path,
      gqlCapture,
    ),
    captureDynamic(api, options.dynamic_path, gqlCapture),
    parseImports(api, options.path),
  ]);
  // Load local scalars after both decorators and dynamic inputs register
  // their project-relative paths. The printed schema needs their metadata.
  for (const type of gqlCapture.getCustomTypes().values()) {
    if (
      !type.importPath ||
      type.scalarInfo ||
      type.enumMap ||
      type.structFields
    ) {
      continue;
    }
    // --path names the application's src directory, which can differ from
    // the invoker's own src directory when using ent-custom-graphql.
    const file = scalarModule(options.path, type.importPath);
    if (file) {
      const mod = await projectLoader.load(file);
      captureScalarInfo(type, mod[type.type]);
    }
  }
  const { nodes, nodesMap } = inputsRead;

  function fromMap<T extends any>(m: Map<string, T>) {
    let result: Data = {};
    for (const [key, value] of m) {
      result[key] = value;
    }
    return result;
  }
  gqlCapture.resolve(nodes);

  let args = fromMap(gqlCapture.getCustomArgs());
  let inputs = fromMap(gqlCapture.getCustomInputObjects());
  let fields = gqlCapture.getProcessedCustomFields();
  let queries = gqlCapture.getProcessedCustomQueries();
  let mutations = gqlCapture.getProcessedCustomMutations();
  let objects = fromMap(gqlCapture.getCustomObjects());
  let interfaces = fromMap(gqlCapture.getCustomInterfaces());
  let unions = fromMap(gqlCapture.getCustomUnions());
  let customTypes = fromMap(gqlCapture.getCustomTypes());

  let classes: Data = {};
  let allFiles: Data = {};

  const buildClasses2 = (args: ProcessedField[]) => {
    args.forEach((arg) => {
      if (arg.isContextArg) {
        return;
      }
      let files = imports.m.get(arg.type);
      if (files?.length !== 1) {
        return;
      }
      let file = files[0];
      let classInfo = file.classes.get(arg.type);
      classes[arg.type] = { ...classInfo, path: file.path };

      buildFiles(file);
    });
  };

  // gather imports from files...
  // format is more compact as needed
  const buildFiles = (f: file) => {
    if (allFiles[f.path]) {
      return;
    }
    let imps: Data = {};
    for (const [key, value] of f.imports) {
      imps[key] = {
        path: value.importPath,
      };
      if (value.defaultImport) {
        imps[key].defaultImport = true;
      }
    }
    allFiles[f.path] = {
      imports: imps,
    };
  };

  const buildClasses = (fields: ProcessedCustomField[]) => {
    fields.forEach((field) => {
      if (field.nodeName && !nodesMap.has(field.nodeName)) {
        let info = imports.getInfoForClass(field.nodeName);
        classes[field.nodeName] = { ...info.class, path: info.file.path };
        buildFiles(info.file);
      }

      buildClasses2(field.args);
      buildClasses2(field.results);
    });
  };
  buildClasses(mutations);
  buildClasses(queries);
  // call for every field in a node
  for (const k in fields) {
    buildClasses(fields[k]);
  }

  await writeJSONToStdout({
    args,
    inputs,
    fields,
    queries,
    mutations,
    classes,
    objects,
    interfaces,
    unions,
    files: allFiles,
    customTypes,
  });
}

main()
  // Imported application modules can leave database pools or other handles open.
  // The awaited stdout write above is the script's final required work, so exit
  // explicitly instead of waiting for the event loop to drain.
  .then(() => exit(0))
  .catch((err) => {
    console.error(err);
    exit(1);
  });
