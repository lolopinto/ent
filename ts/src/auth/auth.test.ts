import { join } from "node:path";
import ts from "typescript";

test("auth declarations use the global Headers type without a direct undici dependency", () => {
  const source = join(__dirname, "auth.ts");
  const program = ts.createProgram([source], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    lib: ["lib.es2020.d.ts"],
    types: ["node"],
    declaration: true,
    emitDeclarationOnly: true,
    skipLibCheck: true,
    esModuleInterop: true,
  });
  let declaration = "";
  program.emit(program.getSourceFile(source), (_, text) => {
    declaration = text;
  });
  expect(declaration).toContain("readonly responseHeaders: Headers;");
  expect(declaration).not.toContain("undici-types");
});
