import { defineConfig } from "../config";
import { parseSchema } from "./parse";

test("runtime targets can accompany extensions and shared revisions", async () => {
  const config = defineConfig({
    runtime: "bun",
    postgresDriver: "pg",
    extensions: [{ name: "vector" }],
    sharedRevisions: { ids: ["first"] },
  });
  const parsed = await parseSchema({}, undefined, config);
  expect(parsed.sharedRevisions?.ids).toEqual(["first"]);
  expect(parsed.globalSchema?.dbExtensions).toMatchObject([{ name: "vector" }]);
});

test.each([
  ["runtime", "deno"],
  ["postgresDriver", "jdbc"],
])("ent.config.ts validates %s before environment overrides", (key, value) => {
  const previous = process.env;
  try {
    process.env = { ...previous, ENT_RUNTIME: "node", ENT_POSTGRES_DRIVER: "pg" };
    expect(() => defineConfig({ [key]: value })).toThrow("invalid " + key);
  } finally {
    process.env = previous;
  }
});

test("shared revisions reach codegen with and without extensions", async () => {
  const sharedRevisions = {
    ids: ["first", "second"],
    ownerSchema: "owner",
    requires: { common: { audit: [], directory: ["slug"] } },
  };
  const config = defineConfig({ sharedRevisions });
  expect(config.extensions).toBeUndefined();
  const parsed = await parseSchema({}, undefined, config);
  expect(parsed.sharedRevisions).toEqual(sharedRevisions);
  expect(parsed.globalSchema).toBeUndefined();

  const both = await parseSchema(
    {},
    undefined,
    defineConfig({ ...config, extensions: [{ name: "vector" }] }),
  );
  expect(both.sharedRevisions).toEqual(sharedRevisions);
  expect(both.globalSchema?.dbExtensions).toMatchObject([{ name: "vector" }]);
});

test.each([
  null,
  { ids: [] },
  { ids: ["first", "first"] },
  { ids: ["first", " "] },
  { ids: ["first"], ownerSchema: "" },
  { ids: ["first"], require: {} },
  { ids: ["first"], requires: null },
  { ids: ["first"], requires: new Map() },
  { ids: ["first"], requires: { common: {} } },
  { ids: ["first"], requires: { common: { directory: "id" } } },
  { ids: ["first"], requires: { common: { directory: [1] } } },
])("rejects invalid shared revisions %j", (sharedRevisions) => {
  expect(() => defineConfig({ sharedRevisions } as any)).toThrow(
    "sharedRevisions",
  );
});
