import { types as pgTypes, type Pool } from "pg";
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

describe("extension initialization", () => {
  afterEach(() => {
    clearExtensionRuntimes();
    jest.restoreAllMocks();
  });

  test("validates configured extensions and batches type parser lookup", async () => {
    const validate = jest.fn();
    const setTypeParser = jest
      .spyOn(pgTypes, "setTypeParser")
      .mockImplementation(() => pgTypes);
    const getTypeParser = jest
      .spyOn(pgTypes, "getTypeParser")
      .mockImplementation((oid: number) => {
        if (oid === (1009 as any)) {
          return ((value: string) => ["POINT(-122.4 37.78)"]) as any;
        }
        return ((value: string) => value) as any;
      });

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
    ]);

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
