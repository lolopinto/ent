import { TypeOverrides, Pool } from "pg";
import { defineConfig } from "../config";
import DB from "./db";
import { loadConfig } from "./config";
import {
  clearExtensionRuntimes,
  initializeExtensions,
  registerExtensionRuntime,
  resolveExtensions,
} from "./extensions";

describe("extension config resolution", () => {
  test("defaults to an empty extension list when runtime config is absent", () => {
    expect(resolveExtensions()).toEqual([]);
  });

  test("normalizes runtime extension configuration", () => {
    expect(
      resolveExtensions([
        {
          name: "vector",
        },
        {
          name: "postgis",
          provisionedBy: "external",
        },
      ]),
    ).toEqual([
      {
        name: "postgis",
        provisionedBy: "external",
        dropCascade: false,
      },
      {
        name: "vector",
        provisionedBy: "ent",
        dropCascade: false,
      },
    ]);
  });

  test("rejects runtimeSchemas extension path configuration", () => {
    const legacy = { name: "example", runtimeSchemas: ["addons"] };
    expect(() => resolveExtensions([legacy])).toThrow("runtimeSchemas");
  });
});

describe("shared extension config", () => {
  afterEach(() => {
    loadConfig({ extensions: [] });
  });

  test("resolves SQL before connecting without reading runtime files", () => {
    const config = defineConfig({
      extensions: [{ name: "vector", installSchema: 'Shared "Types"' }],
    });
    expect(DB.getExtensionSchema("vector")).toBeUndefined();
    loadConfig(config);
    expect(DB.getExtensionSchema("vector")).toBe('Shared "Types"');
    expect(DB.getExtensionSchema("missing")).toBeUndefined();
    expect(DB.instance).toBeUndefined();
    loadConfig({ extensions: [] });
    expect(DB.getExtensionSchema("vector")).toBeUndefined();
  });

  test("a lazy connection validates the same declarations used by early queries", async () => {
    const previousURL = process.env.DB_CONNECTION_STRING;
    const query = jest.spyOn(Pool.prototype, "query").mockImplementation(
      (async () => ({ rows: [] })) as any,
    );
    try {
      process.env.DB_CONNECTION_STRING = "postgres://localhost/extension_test";
      loadConfig(defineConfig({
        extensions: [{ name: "vector", installSchema: "shared" }],
      }));
      expect(DB.getExtensionSchema("vector")).toBe("shared");
      expect(query).not.toHaveBeenCalled();
      const db = DB.getInstance();
      expect(DB.getExtensionSchema("vector")).toBe("shared");
      await expect(db.getPool().query("SELECT 1")).rejects.toThrow(
        'required db extension "vector" is not installed',
      );
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      await DB.instance?.endPool();
      Reflect.deleteProperty(DB, "instance");
      Reflect.deleteProperty(DB, "dialect");
      query.mockRestore();
      if (previousURL === undefined) {
        delete process.env.DB_CONNECTION_STRING;
      } else {
        process.env.DB_CONNECTION_STRING = previousURL;
      }
    }
  });

  test.each([
    null, {}, { codegen: {}, extensions: [] }, { extensions: [null] },
    { extensions: [{ name: "vector", installSchema: "" }] },
    { extensions: [{ name: "vector" }, { name: "VECTOR" }] },
    { extensions: [{ name: "example", runtimeSchemas: ["addons"] }] },
  ])("rejects invalid declarations %j", (config) => {
    expect(() => defineConfig(config as any)).toThrow();
  });
});

describe("extension initialization", () => {
  afterEach(() => {
    clearExtensionRuntimes();
    jest.restoreAllMocks();
  });

  test("validates configured extensions and batches type parser lookup", async () => {
    const validate = jest.fn();
    const types = new TypeOverrides();
    const setTypeParser = jest.spyOn(types, "setTypeParser");
    const getTypeParser = jest.spyOn(types, "getTypeParser");

    registerExtensionRuntime({
      name: "postgis",
      validate,
      types: [
        {
          name: "geometry",
          parse: (value) => value,
        },
        {
          name: "geography",
          parse: (value) => value,
        },
      ],
    });
    registerExtensionRuntime({
      name: "vector",
      types: [
        {
          name: "vector",
          parse: (value) => value,
        },
      ],
    });

    const pool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              extname: "postgis",
              extversion: "3.4.0",
              install_schema: "public",
            },
            {
              extname: "vector",
              extversion: "0.8.1",
              install_schema: "public",
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            { oid: 1234, typname: "geometry", typarray: 1235 },
            { oid: 5678, typname: "geography", typarray: 5679 },
            { oid: 9012, typname: "vector", typarray: 9013 },
          ],
        }),
    } as unknown as Pool;

    await initializeExtensions(pool, [
      {
        name: "postgis",
        version: "3.4.0",
      },
      {
        name: "vector",
        provisionedBy: "external",
      },
    ], "pg", types);

    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("FROM pg_catalog.pg_extension"),
      [["postgis", "vector"]],
    );
    expect(pool.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("FROM pg_catalog.pg_type"),
      [["geometry", "geography", "vector"], ["postgis", "postgis", "vector"]],
    );
    expect(validate).toHaveBeenCalledWith(
      {
        name: "postgis",
        version: "3.4.0",
        installSchema: "public",
      },
      {
        name: "postgis",
        provisionedBy: "ent",
        version: "3.4.0",
        dropCascade: false,
      },
    );
    expect(setTypeParser).toHaveBeenCalledTimes(6);
    expect(getTypeParser).toHaveBeenCalledWith(1009 as any);
  });

  test("throws when a required extension is missing", async () => {
    const pool = {
      query: jest.fn().mockResolvedValue({
        rows: [],
      }),
    } as unknown as Pool;

    await expect(
      initializeExtensions(pool, [
        {
          name: "vector",
        },
      ]),
    ).rejects.toThrow('required db extension "vector" is not installed');
  });

  test("throws when a configured runtime type is missing", async () => {
    registerExtensionRuntime({
      name: "vector",
      types: [
        {
          name: "vector",
          parse: (value) => value,
        },
      ],
    });

    const pool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              extname: "vector",
              extversion: "0.8.1",
              install_schema: "public",
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [],
        }),
    } as unknown as Pool;

    await expect(
      initializeExtensions(pool, [
        {
          name: "vector",
        },
      ]),
    ).rejects.toThrow(
      'required pg type "vector" for db extension "vector" was not found',
    );
  });

  test("respects extension-specific array separators and nested nulls", async () => {
    registerExtensionRuntime({
      name: "postgis",
      types: [{ name: "geometry", parse: (value) => value && "[" + value + "]" }],
    });
    const pool = {
      query: jest.fn().mockResolvedValue({
        rows: [{ oid: 9321, typname: "geometry", typarray: 9322, typdelim: ":" }],
      }),
    } as unknown as Pool;
    const types = new TypeOverrides();
    await initializeExtensions(pool, [], "pg", types);
    const parse = types.getTypeParser(9322 as any) as unknown as (str: string) => unknown;
    expect(parse('{point:NULL:other}')).toEqual(["[point]", null, "[other]"]);
    expect(parse('{{"left:right":a,b}:{NULL:"NULL"}}')).toEqual([
      ["[left:right]", "[a,b]"], [null, "[NULL]"],
    ]);
  });

  test("bun driver rejects extensions that require pg type parsers", async () => {
    registerExtensionRuntime({
      name: "vector",
      types: [
        {
          name: "vector",
          parse: (value) => value,
        },
      ],
    });

    const pool = {
      query: jest.fn().mockResolvedValue({
        rows: [
          {
            extname: "vector",
            extversion: "0.8.1",
            install_schema: "public",
          },
        ],
      }),
    } as unknown as Pool;

    await expect(
      initializeExtensions(
        pool,
        [
          {
            name: "vector",
          },
        ],
        "bun",
      ),
    ).rejects.toThrow(
      'postgresDriver "bun" does not support extension runtime type parsers for: vector',
    );
  });
});

test("Bun rejects import-only parser handlers instead of skipping them", async () => {
  registerExtensionRuntime({ name: "custom", types: [{ name: "color", parse: String }] });
  try {
    await expect(initializeExtensions({ query: async () => ({ rows: [] }) }, [], "bun"))
      .rejects.toThrow(/custom/);
  } finally {
    clearExtensionRuntimes();
  }
});
