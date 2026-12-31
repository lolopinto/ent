import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

test("source transforms preserve generic heritage and move only generated types", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-transform-"));
  const ent = path.join(root, "src/ent");
  const action = path.join(ent, "user/actions/change_action.ts");
  const consumer = path.join(ent, "consumer.ts");
  function run(script: string) {
    execFileSync(
      process.execPath,
      [
        ...(process.versions.bun ? [] : ["--import", require.resolve("tsx")]),
        path.join(__dirname, script),
      ],
      { cwd: root },
    );
  }
  try {
    fs.mkdirSync(path.dirname(action), { recursive: true });
    fs.mkdirSync(path.join(ent, "generated"));
    fs.writeFileSync(
      action,
      "\uFEFF// Action\nexport default class ChangeAction extends Base<User> implements Action<User>, Runnable { save() {} }",
    );
    fs.writeFileSync(
      path.join(ent, "generated/types.ts"),
      "export enum Color { Red }",
    );
    fs.writeFileSync(
      consumer,
      '\uFEFF// Consumer\nimport { Color, User } from "./user"; export const c = Color.Red;',
    );
    run("fix_action_exports.ts");
    run("move_types.ts");
    const source = fs.readFileSync(action, "utf8");
    expect(source).toMatch(/^\uFEFF\/\/ Action\n/);
    const transformed = source.replace(/\s+/g, " ");
    expect(transformed).toContain(
      "export class ChangeAction extends Base<User> implements Action<User>, Runnable",
    );
    expect(transformed).toContain("save()");
    const imports = fs.readFileSync(consumer, "utf8");
    expect(imports.startsWith("\uFEFF")).toBe(true);
    expect(imports).toContain("// Consumer\n");
    expect(imports).toContain('import { Color } from "./generated/types.js"');
    expect(imports).toContain('import { User } from "./user"');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);
