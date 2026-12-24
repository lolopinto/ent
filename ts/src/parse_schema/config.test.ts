import { defineConfig } from "../config";
import { parseSchema } from "./parse";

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
