import { BoundedCacheMap, createLoaderCacheMap } from "./loader";

describe("createLoaderCacheMap", () => {
  const options = { tableName: "users" };

  it("uses the plain map's insertion order for hits and replacements", () => {
    const cache = createLoaderCacheMap<string, number>(options, 2, false);
    expect(cache).not.toBeInstanceOf(BoundedCacheMap);
    cache.set("a", 0);
    cache.set("b", 1);
    expect(cache.get("missing")).toBeUndefined();
    expect(cache.get("a")).toBe(0);
    cache.set("c", 2);
    expect(cache.get("b")).toBeUndefined();
    cache.set("a", 3);
    cache.set("d", 4);
    expect(cache.get("c")).toBeUndefined();
    expect(cache.get("a")).toBe(3);
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    cache.clear();
    expect(cache.get("d")).toBeUndefined();
    cache.set("e", 5);
    expect(cache.get("e")).toBe(5);
  });

  it("evicts by key identity even at a limit of one", () => {
    const cache = createLoaderCacheMap<object, number>(options, 1, false);
    const first = {};
    const second = {};
    cache.set(first, 1);
    cache.set(first, 2);
    expect(cache.get(first)).toBe(2);
    cache.set(second, 3);
    expect(cache.get(first)).toBeUndefined();
    expect(cache.get(second)).toBe(3);
  });

  it("keeps zero unbounded and preserves the logging adapter", () => {
    const plain = createLoaderCacheMap(options, 0, false);
    plain.set("a", 1);
    plain.set("b", 2);
    expect(plain.get("a")).toBe(1);
    const logged = createLoaderCacheMap(options, 1, true);
    expect(logged).toBeInstanceOf(BoundedCacheMap);
    logged.set("a", 1);
    logged.set("b", 2);
    expect(logged.get("a")).toBeUndefined();
    expect(logged.get("b")).toBe(2);
  });
});

describe("BoundedCacheMap", () => {
  it("evicts the oldest entry when max size is exceeded", () => {
    const baseMap = new Map<string, number>();
    const cacheMap = new BoundedCacheMap(baseMap, 2);

    cacheMap.set("a", 1);
    cacheMap.set("b", 2);
    cacheMap.set("c", 3);

    expect(baseMap.size).toBe(2);
    expect(cacheMap.get("a")).toBeUndefined();
    expect(cacheMap.get("b")).toBe(2);
    expect(cacheMap.get("c")).toBe(3);
  });
});
