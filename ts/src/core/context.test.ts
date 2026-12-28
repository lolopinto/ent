import {
  ContextCache,
  getContextCacheMaxDiscardedLoaders,
  setContextCacheMaxDiscardedLoaders,
} from "./context";
import { QueryOptions } from "./base";
import * as clause from "./clause";

describe("ContextCache", () => {
  const options: QueryOptions = {
    tableName: "users",
    fields: ["id"],
    clause: clause.Eq("id", 1),
  };
  const makeLoader = () => ({
    load: async (key: string) => key,
    loadMany: async (keys: string[]) => keys,
    clearAll: jest.fn(),
  });

  // Inspect storage without calling the public getters, which allocate on access.
  function collections(cache: ContextCache) {
    return Object.values(cache).filter(
      // Count query cache wrappers as well as the loader maps and arrays.
      (value) => value !== null && typeof value === "object",
    );
  }

  it("allocates no collections for unused caches, misses, or invalidation", () => {
    const cache = new ContextCache();
    expect(collections(cache)).toHaveLength(0);
    const initial = cache.queryCacheVersion;
    cache.clearCache();
    expect(cache.queryCacheVersion).toBeGreaterThan(initial);
    expect(collections(cache)).toHaveLength(0);
    expect(cache.getCachedRow(options)).toBeNull();
    expect(cache.getCachedRows(options)).toBeNull();
    expect(collections(cache)).toHaveLength(0);
    cache.clearCache();
    const beforeReset = cache.queryCacheVersion;
    cache.reset();
    expect(cache.queryCacheVersion).toBeGreaterThan(beforeReset);
    expect(collections(cache)).toHaveLength(0);
  });

  it("allocates row and list caches independently and invalidates both", () => {
    const cache = new ContextCache();
    const row = { id: 1 };
    const rows = [row];
    cache.primeCache(options, row);
    expect(cache.getCachedRow(options)).toBe(row);
    expect(cache.getCachedRows(options)).toBeNull();
    expect(collections(cache)).toHaveLength(1);
    cache.primeCache(options, rows);
    expect(cache.getCachedRows(options)).toBe(rows);
    expect(collections(cache)).toHaveLength(2);

    cache.clearCache();
    expect(cache.getCachedRow(options)).toBeNull();
    expect(cache.getCachedRows(options)).toBeNull();
    cache.primeCache(options, rows);
    expect(cache.getCachedRows(options)).toBe(rows);
  });

  it("allocates only the requested caches and drops pending results on reset", async () => {
    const cache = new ContextCache();
    const row = { id: 1 };
    const one = cache.loadCachedRow(options, async () => row);
    expect(collections(cache)).toHaveLength(1);
    const many = cache.loadCachedRows(options, async () => [row]);
    expect(collections(cache)).toHaveLength(2);
    cache.reset();
    expect(await one).toBe(row);
    expect(await many).toEqual([row]);
    expect(cache.getCachedRow(options)).toBeNull();
    expect(cache.getCachedRows(options)).toBeNull();
  });

  it("clears both kinds of loaders and keeps invalidating held references until reset", () => {
    const cache = new ContextCache();
    const single = cache.getLoader("users", makeLoader);
    expect(cache.getLoader("users", makeLoader)).toBe(single);
    expect(collections(cache)).toHaveLength(1);
    const many = cache.getLoaderWithLoadMany("users", makeLoader);
    expect(cache.getLoaderWithLoadMany("users", makeLoader)).toBe(many);
    expect(collections(cache)).toHaveLength(2);

    cache.clearCache();
    expect(cache.loaders.size).toBe(0);
    expect(cache.loaderWithLoadMany.size).toBe(0);
    expect(cache.discardedLoaders).toEqual([single, many]);
    cache.clearCache();
    cache.reset();
    cache.clearCache();
    expect(single.clearAll).toHaveBeenCalledTimes(3);
    expect(many.clearAll).toHaveBeenCalledTimes(3);
    expect(cache.discardedLoaders).toHaveLength(0);
  });

  it("uses and clears caller-supplied loader collections", () => {
    const cache = new ContextCache();
    const single = makeLoader();
    const many = makeLoader();
    const previous = makeLoader();
    const loaders = new Map([["users", single]]);
    const batchLoaders = new Map([["users", many]]);
    cache.loaders = loaders;
    cache.loaderWithLoadMany = batchLoaders;
    cache.discardedLoaders = [previous];

    expect(cache.getLoader("users", makeLoader)).toBe(single);
    expect(cache.getLoaderWithLoadMany("users", makeLoader)).toBe(many);
    cache.reset();
    expect(loaders.size).toBe(0);
    expect(batchLoaders.size).toBe(0);
    expect(previous.clearAll).toHaveBeenCalledTimes(1);
    expect(single.clearAll).toHaveBeenCalledTimes(1);
    expect(many.clearAll).toHaveBeenCalledTimes(1);
    expect(collections(cache)).toHaveLength(2);
  });

  it("skips discarded loader storage when retention is disabled", () => {
    const previous = getContextCacheMaxDiscardedLoaders();
    try {
      setContextCacheMaxDiscardedLoaders(0);
      const cache = new ContextCache();
      const loader = cache.getLoader("users", makeLoader);
      cache.clearCache();
      cache.clearCache();
      expect(loader.clearAll).toHaveBeenCalledTimes(1);
      expect(collections(cache)).toEqual([cache.loaders]);
    } finally {
      setContextCacheMaxDiscardedLoaders(previous);
    }
  });

  it("caps discarded loaders after repeated clearCache calls", () => {
    const previous = getContextCacheMaxDiscardedLoaders();

    try {
      setContextCacheMaxDiscardedLoaders(2);
      const cache = new ContextCache();
      for (let i = 0; i < 5; i++) {
        cache.getLoader(`loader:${i}`, makeLoader);
        cache.clearCache();
      }

      expect(cache.discardedLoaders.length).toBe(2);
    } finally {
      setContextCacheMaxDiscardedLoaders(previous);
    }
  });

  test("query cache keys include limit/offset/orderby/join", () => {
    const cache = new ContextCache();
    const baseOptions: QueryOptions = {
      tableName: "users",
      fields: ["id", "name"],
      clause: clause.Eq("id", 1),
      distinct: false,
      alias: "u",
      fieldsAlias: "u",
      disableFieldsAlias: false,
      disableDefaultOrderByAlias: false,
      groupby: "id",
      orderby: [{ column: "id", direction: "ASC" }],
      join: [
        {
          tableName: "teams",
          alias: "t",
          clause: clause.Eq("team_id", 1, "t"),
          type: "left",
        },
      ],
      limit: 10,
      offset: 5,
    };
    const rows = [{ id: 1, name: "A" }];

    cache.primeCache(baseOptions, rows);

    expect(cache.getCachedRows({ ...baseOptions })).toBe(rows);

    expect(cache.getCachedRows({ ...baseOptions, limit: 11 })).toBeNull();
    expect(cache.getCachedRows({ ...baseOptions, offset: 6 })).toBeNull();
    expect(
      cache.getCachedRows({
        ...baseOptions,
        orderby: [{ column: "id", direction: "DESC" }],
      }),
    ).toBeNull();
    expect(
      cache.getCachedRows({
        ...baseOptions,
        join: [
          {
            tableName: "teams",
            alias: "t",
            clause: clause.Eq("team_id", 2, "t"),
            type: "left",
          },
        ],
      }),
    ).toBeNull();
  });

  test("query cache keys include computed field and order expressions", () => {
    const cache = new ContextCache();
    const expression = (key: string) =>
      clause.ParameterizedExpression(
        key,
        (idx, alias) =>
          `distance(${alias ? `${alias}.location` : "location"}, $${idx}, $${idx + 1})`,
        [12.3, 45.6],
      );
    const baseOptions: QueryOptions = {
      tableName: "places",
      alias: "p",
      fields: ["id", { alias: "distance", expression: expression("same") }],
      clause: clause.Eq("id", 1),
      orderby: [
        {
          column: "distance",
          direction: "ASC",
          expression: expression("same"),
        },
      ],
    };
    const rows = [{ id: 1, distance: 5 }];

    cache.primeCache(baseOptions, rows);

    expect(
      cache.getCachedRows({
        ...baseOptions,
        fields: ["id", { alias: "distance", expression: expression("same") }],
        orderby: [
          {
            column: "distance",
            direction: "ASC",
            expression: expression("same"),
          },
        ],
      }),
    ).toBe(rows);

    expect(
      cache.getCachedRows({
        ...baseOptions,
        orderby: [
          {
            column: "distance",
            direction: "ASC",
            expression: expression("different"),
          },
        ],
      }),
    ).toBeNull();
  });
});
