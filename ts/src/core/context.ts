import { IncomingMessage, ServerResponse } from "http";
import { Data, Loader, LoaderWithLoadMany, QueryOptions, Viewer } from "./base";

import { Context } from "./base";
import { createBoundedCacheMap } from "./loaders/loader";
import { logIf } from "./logger";
import { stableStringify, cacheDiagnosticKey } from "./cache_utils";
import { getOnQueryCacheHit } from "./metrics";
import { getOrderByKey, getSelectFieldsKey } from "./query_impl";

const DEFAULT_MAX_DISCARDED_LOADERS = 1000;
let maxDiscardedLoaders = DEFAULT_MAX_DISCARDED_LOADERS;

export function getContextCacheMaxDiscardedLoaders(): number {
  return maxDiscardedLoaders;
}

export function setContextCacheMaxDiscardedLoaders(size?: number | null) {
  if (size === undefined || size === null) {
    maxDiscardedLoaders = DEFAULT_MAX_DISCARDED_LOADERS;
    return;
  }
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`maxDiscardedLoaders must be a non-negative number`);
  }
  maxDiscardedLoaders = Math.floor(size);
}

// RequestBasedContext e.g. from an HTTP request with a server/response conponent
export interface RequestContext<TViewer extends Viewer = Viewer>
  extends Context<TViewer> {
  authViewer(viewer: TViewer): Promise<void>; //logs user in and changes viewer to this
  logout(): Promise<void>;
  request: IncomingMessage;
  response: ServerResponse;
}

export function getContextCacheKey(options: QueryOptions): string {
  const parts: string[] = [
    `fields:${getSelectFieldsKey(options.fields)}`,
    `clause:${options.clause.instanceKey()}`,
  ];
  if (options.distinct !== undefined) {
    parts.push(`distinct:${options.distinct}`);
  }
  if (options.alias !== undefined) {
    parts.push(`alias:${options.alias}`);
  }
  if (options.fieldsAlias !== undefined) {
    parts.push(`fieldsAlias:${options.fieldsAlias}`);
  }
  if (options.disableFieldsAlias !== undefined) {
    parts.push(`disableFieldsAlias:${options.disableFieldsAlias}`);
  }
  if (options.disableDefaultOrderByAlias !== undefined) {
    parts.push(
      `disableDefaultOrderByAlias:${options.disableDefaultOrderByAlias}`,
    );
  }
  if (options.groupby !== undefined) {
    parts.push(`groupby:${options.groupby}`);
  }
  if (options.orderby) {
    parts.push(`orderby:${getOrderByKey(options.orderby)}`);
  }
  if (options.join) {
    const joinKey = options.join.map((join) => ({
      type: join.type ?? "inner",
      tableName: join.tableName,
      alias: join.alias,
      clause: join.clause.instanceKey(),
    }));
    parts.push(`join:${stableStringify(joinKey)}`);
  }
  if (options.limit !== undefined) {
    parts.push(`limit:${options.limit}`);
  }
  if (options.offset !== undefined) {
    parts.push(`offset:${options.offset}`);
  }
  return parts.join(",");
}

// Pending reads stay separate so LRU pressure cannot evict a query in flight.
// Each cache owns one result shape. Only undefined denotes a cache miss.
class QueryCache<T> {
  private values = createBoundedCacheMap(new Map<string, T>());
  private pending = new Map<string, Promise<T>>();

  private hit(tableName: string, key: string) {
    getOnQueryCacheHit()?.({ tableName, key: cacheDiagnosticKey(key) });
    logIf("cache", () => ({ "cache-hit": cacheDiagnosticKey(key), tableName }));
  }

  get(options: QueryOptions) {
    const key = getContextCacheKey(options);
    const value = this.values.get(JSON.stringify([options.tableName, key]));
    if (value !== undefined) {
      this.hit(options.tableName, key);
    }
    return value;
  }

  prime(options: QueryOptions, value: T) {
    const id = JSON.stringify([options.tableName, getContextCacheKey(options)]);
    this.pending.delete(id);
    this.values.set(id, value);
  }

  async load(options: QueryOptions, read: () => Promise<T>): Promise<T> {
    const key = getContextCacheKey(options);
    const id = JSON.stringify([options.tableName, key]);
    const value = this.values.get(id);
    if (value !== undefined) {
      this.hit(options.tableName, key);
      return value;
    }
    const existing = this.pending.get(id);
    if (existing) {
      this.hit(options.tableName, key);
      return existing;
    }

    const work = read();
    this.pending.set(id, work);
    try {
      const result = await work;
      // A write, reset or explicit prime may have superseded this read.
      if (result !== undefined && this.pending.get(id) === work) {
        this.values.set(id, result);
      }
      return result;
    } finally {
      if (this.pending.get(id) === work) {
        this.pending.delete(id);
      }
    }
  }

  clear() {
    this.pending.clear();
    this.values.clear();
  }
}

export class ContextCache {
  private version = 0;
  get queryCacheVersion() {
    return this.version;
  }

  loaders: Map<string, Loader<any, any>> = new Map();
  // we should eventually combine the two but better for typing to be separate for now
  loaderWithLoadMany: Map<string, LoaderWithLoadMany<any, any>> = new Map();

  // keep track of discarded loaders in case someone ends up holding onto a reference
  // so that we can call clearAll() on them
  discardedLoaders: Loader<any, any>[] = [];

  getLoader<K, V>(name: string, create: () => Loader<K, V>): Loader<K, V> {
    let l = this.loaders.get(name);
    if (l) {
      return l;
    }
    logIf(
      "debug",
      () => `new context-aware loader created for ${cacheDiagnosticKey(name)}`,
    );
    l = create();
    this.loaders.set(name, l);
    return l;
  }

  getLoaderWithLoadMany<K, V>(
    name: string,
    create: () => LoaderWithLoadMany<K, V>,
  ): LoaderWithLoadMany<K, V> {
    let l = this.loaderWithLoadMany.get(name);
    if (l) {
      return l;
    }
    logIf(
      "debug",
      () => `new context-aware loader created for ${cacheDiagnosticKey(name)}`,
    );
    l = create();
    this.loaderWithLoadMany.set(name, l);
    return l;
  }

  private itemMap = new QueryCache<Data | null | undefined>();
  private listMap = new QueryCache<Data[]>();

  loadCachedRow(
    options: QueryOptions,
    read: () => Promise<Data | null | undefined>,
  ) {
    return this.itemMap.load(options, read);
  }

  loadCachedRows(options: QueryOptions, read: () => Promise<Data[]>) {
    return this.listMap.load(options, read);
  }

  getCachedRows(options: QueryOptions): Data[] | null {
    return this.listMap.get(options) ?? null;
  }

  getCachedRow(options: QueryOptions): Data | null {
    return this.itemMap.get(options) ?? null;
  }

  primeCache(options: QueryOptions, rows: Data[]): void;
  primeCache(options: QueryOptions, rows: Data): void;
  primeCache(options: QueryOptions, rows: Data[] | Data): void {
    if (Array.isArray(rows)) {
      this.listMap.prime(options, rows);
    } else {
      this.itemMap.prime(options, rows);
    }
  }

  clearCache(): void {
    this.version++;
    this.discardedLoaders.forEach((l) => l.clearAll());

    for (const [_key, loader] of this.loaders) {
      loader.clearAll();
      this.discardedLoaders.push(loader);
    }
    for (const [_key, loader] of this.loaderWithLoadMany) {
      loader.clearAll();
      this.discardedLoaders.push(loader);
    }
    this.loaders.clear();
    this.loaderWithLoadMany.clear();
    this.itemMap.clear();
    this.listMap.clear();

    if (maxDiscardedLoaders === 0) {
      this.discardedLoaders = [];
      return;
    }
    if (this.discardedLoaders.length > maxDiscardedLoaders) {
      this.discardedLoaders = this.discardedLoaders.slice(-maxDiscardedLoaders);
    }
  }

  /**
   * reset clears the cache and resets the discarded loaders
   * this is used in long-running things like tests or websocket connections where the same Context or ContextCache is being used repeatedly
   */
  reset(): void {
    this.clearCache();
    this.discardedLoaders = [];
  }
}
