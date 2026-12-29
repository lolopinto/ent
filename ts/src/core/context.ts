import { getTransactionState } from "./transaction_context";
import { IncomingMessage, ServerResponse } from "node:http";
import { Data, Loader, LoaderWithLoadMany, QueryOptions, Viewer } from "./base";

import { Context } from "./base";
import { createBoundedCacheMap } from "./loaders/loader";
import { logIf } from "./logger";
import { stableStringify, cacheDiagnosticKey } from "./cache_utils";
import { getOnQueryCacheHit, type QueryCacheHitMetrics } from "./metrics";
import { getOrderByKey, getSelectFieldsKey } from "./query_impl";

/** Resolve both cached data and its version against the current attempt. */
export function getContextCache(context?: Context): Context["cache"] {
  const cache = context?.cache;
  const state = getTransactionState();
  if (!state || !cache) {
    return cache;
  }
  let local = state.caches.get(cache);
  if (!local) {
    local = new ContextCache();
    state.caches.set(cache, local);
  }
  return state.validating ? undefined : local;
}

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

/**
 * Check for Node HTTP and request authentication, including custom
 * RequestContext implementations. Express-specific fields require a separate check.
 */
export function isRequestContext<TViewer extends Viewer>(
  context: Context<TViewer>,
): context is RequestContext<TViewer> {
  return (
    "request" in context &&
    context.request instanceof IncomingMessage &&
    "response" in context &&
    context.response instanceof ServerResponse &&
    "authViewer" in context &&
    typeof context.authViewer === "function" &&
    "logout" in context &&
    typeof context.logout === "function"
  );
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
  private pending?: Map<string, Promise<T>>;

  private hit(
    tableName: string,
    key: string,
    source: QueryCacheHitMetrics["source"] = "completed",
  ) {
    getOnQueryCacheHit()?.({ tableName, key: cacheDiagnosticKey(key), source });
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
    this.pending?.delete(id);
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
    this.pending ??= new Map();
    const existing = this.pending.get(id);
    if (existing) {
      this.hit(options.tableName, key, "inflight");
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
    this.pending?.clear();
    this.values.clear();
  }
}

export class ContextCache {
  private version = 0;
  get queryCacheVersion() {
    return this.version;
  }

  // A mutation may only ever clear this cache. Keep the public collections
  // writable, but use their backing fields during invalidation to avoid creating them.
  private loaderMap?: Map<string, Loader<any, any>>;
  private loadManyMap?: Map<string, LoaderWithLoadMany<any, any>>;
  private discarded?: Loader<any, any>[];

  get loaders() {
    this.loaderMap ??= new Map();
    return this.loaderMap;
  }

  set loaders(value) {
    this.loaderMap = value;
  }

  get loaderWithLoadMany() {
    this.loadManyMap ??= new Map();
    return this.loadManyMap;
  }

  set loaderWithLoadMany(value) {
    this.loadManyMap = value;
  }

  get discardedLoaders() {
    this.discarded ??= [];
    return this.discarded;
  }

  set discardedLoaders(value) {
    this.discarded = value;
  }

  getLoader<K, V>(name: string, create: () => Loader<K, V>): Loader<K, V> {
    let l = this.loaderMap?.get(name);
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
    let l = this.loadManyMap?.get(name);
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

  private itemMap?: QueryCache<Data | null | undefined>;
  private listMap?: QueryCache<Data[]>;

  loadCachedRow(
    options: QueryOptions,
    read: () => Promise<Data | null | undefined>,
  ) {
    this.itemMap ??= new QueryCache<Data | null | undefined>();
    return this.itemMap.load(options, read);
  }

  loadCachedRows(options: QueryOptions, read: () => Promise<Data[]>) {
    this.listMap ??= new QueryCache<Data[]>();
    return this.listMap.load(options, read);
  }

  getCachedRows(options: QueryOptions): Data[] | null {
    return this.listMap?.get(options) ?? null;
  }

  getCachedRow(options: QueryOptions): Data | null {
    return this.itemMap?.get(options) ?? null;
  }

  primeCache(options: QueryOptions, rows: Data[]): void;
  primeCache(options: QueryOptions, rows: Data): void;
  primeCache(options: QueryOptions, rows: Data[] | Data): void {
    if (Array.isArray(rows)) {
      this.listMap ??= new QueryCache<Data[]>();
      this.listMap.prime(options, rows);
    } else {
      this.itemMap ??= new QueryCache<Data | null | undefined>();
      this.itemMap.prime(options, rows);
    }
  }

  private clearLoaders(
    loaders: Map<string, Loader<any, any>> | undefined,
    retain: boolean,
  ): void {
    if (!loaders?.size) {
      return;
    }
    for (const loader of loaders.values()) {
      loader.clearAll();
      if (retain) {
        this.discardedLoaders.push(loader);
      }
    }
    loaders.clear();
  }

  private clear(limit: number): void {
    this.version++;
    // Callers may still hold loaders discarded by an earlier mutation.
    this.discarded?.forEach((loader) => loader.clearAll());
    this.clearLoaders(this.loaderMap, limit > 0);
    this.clearLoaders(this.loadManyMap, limit > 0);
    this.itemMap?.clear();
    this.listMap?.clear();

    if (this.discarded && limit === 0) {
      this.discarded = undefined;
    } else if (this.discarded && this.discarded.length > limit) {
      this.discarded = this.discarded.slice(-limit);
    }
  }

  clearCache(): void {
    this.clear(maxDiscardedLoaders);
  }

  /**
   * reset clears the cache and resets the discarded loaders
   * this is used in long-running things like tests or websocket connections where the same Context or ContextCache is being used repeatedly
   */
  reset(): void {
    this.clear(0);
  }
}
