import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkSchemaImports } from "./check_imports";

let root: string;
function put(name: string, text: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-check-imports-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test.each([
  'import { named } from "./user_schema.js"',
  'import type { User } from "./user_schema"',
  'const { named } = require("./user_schema.ts")',
  'export const named = import("./user_schema.js")',
])(
  "rejects a surviving reference without executing the module: %s",
  async (source) => {
    const target = put(
      "src/schema/user_schema.ts",
      "throw new Error('never run')",
    );
    put("src/schema/contact_schema.ts", source);
    await expect(checkSchemaImports(root, target)).rejects.toThrow(
      /user_schema.ts.*contact_schema.ts/,
    );
    expect(fs.readFileSync(target, "utf8")).toBe(
      "throw new Error('never run')",
    );
  },
);

test("checks re-exports through aliases and cyclic helpers", async () => {
  const target = put("src/schema/user_schema.ts", "export const named = {}");
  put(
    "tsconfig.json",
    '{"compilerOptions":{"paths":{"@helpers/*":["./src/helpers/*"]}}}',
  );
  put(
    "src/schema/__global__schema.ts",
    'import { named } from "@helpers/index"',
  );
  put("src/helpers/index.ts", 'export * from "./common.js"');
  put(
    "src/helpers/common.ts",
    'import "./index"; export * from "../schema/user_schema.js"',
  );
  await expect(checkSchemaImports(root, target)).rejects.toThrow(
    /common.ts imports/,
  );
});

test("checks the development target of package imports from ent.config.ts", async () => {
  put(
    "package.json",
    '{"type":"module","imports":{"#src/*":{"development":"./src/*.ts","default":"./dist/*.js"}}}',
  );
  const target = put("src/schema/user_schema.ts", "");
  put("ent.config.ts", 'import "#src/schema/user_schema"');
  await expect(checkSchemaImports(root, target)).rejects.toThrow(
    /ent.config.ts imports/,
  );
});

test("allows shared helpers and ignores unrelated files and imports of the removed entry point itself", async () => {
  const target = put(
    "src/schema/user_schema.ts",
    'import "./patterns/name"; import "./only_user"',
  );
  put("src/schema/only_user/index.ts", 'export * from "../user_schema"');
  put("src/schema/patterns/name.ts", 'export const name = "user_schema"');
  put(
    "src/schema/contact_schema.ts",
    'import "./patterns/name"; // import "./user_schema"',
  );
  await checkSchemaImports(root, target);
});
