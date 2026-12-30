// Jest runs tests as CommonJS, including files mapped to other packages' src/.
// Type-check the project with tsc separately. Reuse one compiler per worker.
const { createRequire } = require("node:module");
const path = require("node:path");
let compiler;

module.exports = {
  process(source, fileName, { config }) {
    if (!compiler) {
      const load = createRequire(path.join(config.rootDir, "package.json"));
      const { API, ModuleKind, ScriptTarget } = load("typescript/sync");
      const api = new API({ cwd: config.rootDir });
      process.once("exit", () => api.close());
      const { options } = api.parseConfigFile(
        path.join(config.rootDir, "tsconfig.json"),
      );
      const compilerOptions = {
        module: ModuleKind.NodeNext,
        target: options.target ?? ScriptTarget.ES2020,
        experimentalDecorators: options.experimentalDecorators,
        emitDecoratorMetadata: options.emitDecoratorMetadata,
        inlineSources: true,
        inlineSourceMap: true,
      };
      compiler = (input, file) =>
        api.transpileModule(input, { fileName: file, compilerOptions });
    }
    return { code: compiler(source, fileName).outputText };
  },
};
