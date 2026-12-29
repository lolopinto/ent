import { IncomingMessage, ServerResponse } from "http";
import { Data, Loader, LoaderWithLoadMany, QueryOptions, Viewer } from "./base";

import { Context } from "./base";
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

  private itemMap?: Map<string, Map<string, Data>>;
  private listMap?: Map<string, Map<string, Data[]>>;

  getCachedRows(options: QueryOptions): Data[] | null {
    const m = this.listMap?.get(options.tableName);
    if (!m) {
      return null;
    }
    const key = getContextCacheKey(options);
    let rows = m.get(key);
    if (rows) {
      const hook = getOnQueryCacheHit();
      if (hook) {
        hook({
          tableName: options.tableName,
          key: cacheDiagnosticKey(key),
        });
      }
      logIf("cache", () => ({
        "cache-hit": cacheDiagnosticKey(key),
        tableName: options.tableName,
      }));
    }
    return rows || null;
  }

  getCachedRow(options: QueryOptions): Data | null {
    const m = this.itemMap?.get(options.tableName);
    if (!m) {
      return null;
    }
    const key = getContextCacheKey(options);
    let row = m.get(key);
    if (row) {
      const hook = getOnQueryCacheHit();
      if (hook) {
        hook({
          tableName: options.tableName,
          key: cacheDiagnosticKey(key),
        });
      }
      logIf("cache", () => ({
        "cache-hit": cacheDiagnosticKey(key),
        tableName: options.tableName,
      }));
    }
    return row || null;
  }

  primeCache(options: QueryOptions, rows: Data[]): void;
  primeCache(options: QueryOptions, rows: Data): void;
  primeCache(options: QueryOptions, rows: Data[] | Data): void {
    const key = getContextCacheKey(options);
    if (Array.isArray(rows)) {
      this.listMap ??= new Map();
      const m = this.listMap.get(options.tableName) ?? new Map();
      m.set(key, rows);
      this.listMap.set(options.tableName, m);
    } else {
      this.itemMap ??= new Map();
      const m = this.itemMap.get(options.tableName) ?? new Map();
      m.set(key, rows);
      this.itemMap.set(options.tableName, m);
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
