import { TypeOverrides, type Pool } from "pg";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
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

describe("generated extension metadata", () => {
  const cwd = process.cwd();
  const previousEnv = process.env.NODE_ENV;
  let root: string;
  let file: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-extensions-"));
    fs.mkdirSync(path.join(root, ".git"));
    const app = path.join(root, "backend");
    file = path.join(app, "src/schema/.ent/extensions.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(app, "package.json"), "{}");
    fs.writeFileSync(file, JSON.stringify({
      extensions: [{ name: "vector", installSchema: 'Shared "Types"' }],
    }));
    process.chdir(app);
  });

  afterEach(() => {
    process.chdir(cwd);
    if (previousEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousEnv;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("resolves lazy queries before opening a connection in production", () => {
    process.env.NODE_ENV = "production";
    loadConfig({});
    expect(DB.getExtensionSchema("vector")).toBe('Shared "Types"');
    expect(DB.getExtensionSchema("missing")).toBeUndefined();
    expect(DB.instance).toBeUndefined();
    process.chdir("src");
    expect(resolveExtensions()[0].installSchema).toBe('Shared "Types"');
  });

  test("does not inherit a parent application's extensions", () => {
    fs.writeFileSync("src/package.json", "{}");
    process.chdir("src");
    expect(resolveExtensions()).toEqual([]);
  });

  test("explicit config replaces generated metadata, including an empty list", () => {
    fs.writeFileSync(file, "invalid");
    expect(resolveExtensions([])).toEqual([]);
    expect(resolveExtensions([{ name: "vector", installSchema: "other" }]))
      .toMatchObject([{ name: "vector", installSchema: "other" }]);
  });

  test.each([
    "{", "null", "{}", '{"extensions":{}}', '{"extensions":[null]}',
    '{"extensions":[{"name":"vector","installSchema":""}]}',
    '{"extensions":[{"name":"vector"},{"name":"VECTOR"}]}',
  ])("reports invalid metadata without silently falling back to public (%s)", (raw) => {
    fs.writeFileSync(file, raw);
    expect(() => resolveExtensions()).toThrow("extensions.json");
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
