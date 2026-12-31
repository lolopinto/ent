import { join } from "node:path";

test("auth declarations use the global Headers type without a direct undici dependency", async () => {
  const ts = await import("typescript/async");
  await using api = new ts.API({ cwd: process.cwd() });
  const source = join(__dirname, "auth.ts");
  await using program = await api.createProgram([source], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.NodeNext,
    rootDir: join(__dirname, ".."),
    lib: ["lib.es2020.d.ts"],
    types: ["node"],
    declaration: true,
    emitDeclarationOnly: true,
    skipLibCheck: true,
    esModuleInterop: true,
  });
  const output = await program.emitToString();
  const declaration = [...output.outputFiles].find(([name]) =>
    name.endsWith("/auth/auth.d.ts"),
  )?.[1].text;
  expect(declaration).toContain("readonly responseHeaders: Headers;");
  expect(declaration).not.toContain("undici-types");
});
