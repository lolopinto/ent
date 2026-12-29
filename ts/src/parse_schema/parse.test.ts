import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { defineConfig } from "../config";
import { readEntConfig } from "./config";
import { ActionOperation, FieldMap, Schema } from "../schema";
import { StringType } from "../schema/field";
import { BaseEntSchema, EntSchema } from "../schema/base_schema";
import { parseSchema } from "./parse";

test("legacy class", async () => {
  class Foo extends BaseEntSchema {
    fields: FieldMap = {
      name: StringType(),
    };
  }

  await parseSchema({ foo: Foo });
});

test("implicit schema", async () => {
  const Foo: Schema = {
    fields: {
      name: StringType(),
    },
  };

  await parseSchema({ foo: Foo });
});

test("new API with constructor config", async () => {
  const Foo = new EntSchema({
    fields: {
      name: StringType(),
    },
  });

  await parseSchema({ foo: Foo });
});

test("transactionScope applies only to the declared action", async () => {
  const account = new EntSchema({
    fields: { name: StringType() },
    actions: [
      { operation: ActionOperation.Create },
      { operation: ActionOperation.Edit, transactionScope: "serializable" },
    ],
  });
  const parsed = await parseSchema({ account });
  expect(parsed.schemas.account.actions).toEqual(account.actions);
});

test.each([ActionOperation.Edit, ActionOperation.Mutations])(
  "transactionScope rejects __canFailBETA on operation %s",
  async (operation) => {
    const account = new EntSchema({
      fields: { name: StringType() },
      actions: [
        { operation, transactionScope: "serializable", __canFailBETA: true },
      ],
    });
    await expect(parseSchema({ account })).rejects.toThrow(
      /transactionScope.*__canFailBETA/,
    );
  },
);

test("unsupported transactionScope values fail during schema parsing", async () => {
  const account = new EntSchema({
    fields: { name: StringType() },
    actions: [
      // @ts-expect-error schema inputs can also come from JavaScript
      { operation: ActionOperation.Edit, transactionScope: "read committed" },
    ],
  });
  await expect(parseSchema({ account })).rejects.toThrow("transactionScope");
});

test("a grouped edge action cannot silently opt out with an empty scope", async () => {
  const event = new EntSchema({
    fields: { name: StringType() },
    edgeGroups: [
      {
        name: "rsvps",
        groupStatusName: "RsvpStatus",
        assocEdges: [
          {
            name: "invited",
            schemaName: "User",
            edgeActions: [
              // @ts-expect-error invalid JavaScript input would be lost in Go
              { operation: ActionOperation.AddEdge, transactionScope: "" },
            ],
          },
        ],
      },
    ],
  });
  await expect(parseSchema({ event })).rejects.toThrow("transactionScope");
});

test("config alone supplies extensions without importing a global schema", async () => {
  const config = defineConfig({
    extensions: [
      { name: "vector", provisionedBy: "external", dropCascade: true },
      { name: "postgis", installSchema: "public" },
    ],
  });
  const parsed = await parseSchema({}, undefined, config);
  expect(parsed.globalSchema?.init).toBe(false);
  expect(parsed.globalSchema?.dbExtensions).toEqual([
    { name: "postgis", provisionedBy: "ent", installSchema: "public", dropCascade: false },
    { name: "vector", provisionedBy: "external", dropCascade: true },
  ]);
  const withFields = await parseSchema({}, { fields: {} }, config);
  expect(withFields.globalSchema?.init).toBe(true);
  expect(withFields.globalSchema?.dbExtensions).toEqual(config.extensions);
  expect((await parseSchema({}, undefined, defineConfig({ extensions: [] }))).globalSchema).toBeUndefined();
});

test("rejects obsolete global declarations even with an ent.config.ts", async () => {
  const legacy = { fields: {}, dbExtensions: [{ name: "vector" }] };
  await expect(parseSchema({}, legacy)).rejects.toThrow("ent.config.ts");
  await expect(parseSchema({}, legacy, defineConfig({ extensions: [] }))).rejects.toThrow("ent.config.ts");
});

test.each(["", "src"])("reads only the application config in %s", (dir) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-config-"));
  const app = path.join(root, "backend");
  const schema = path.join(app, "src", "schema");
  try {
    fs.mkdirSync(schema, { recursive: true });
    fs.writeFileSync(path.join(root, "ent.config.ts"), 'throw new Error("parent config loaded");');
    expect(readEntConfig(schema)).toBeUndefined();
    fs.writeFileSync(path.join(app, dir, "ent.config.ts"),
      'export default { extensions: [{ name: "hstore", installSchema: "shared" }] };');
    expect(readEntConfig(schema)?.extensions).toMatchObject([{ name: "hstore", installSchema: "shared" }]);
    fs.writeFileSync(path.join(app, dir ? "" : "src", "ent.config.ts"), "export default {};");
    expect(() => readEntConfig(schema)).toThrow("only one");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
