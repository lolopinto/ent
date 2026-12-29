import { assertReader, readVersion } from "../transaction_context";
import { getContextCache } from "../context";
import type { Field } from "../../schema/schema";
import { jsonStorage } from "../query_expression";
import { buildQueryData, getSelectFieldsKey } from "../query_impl";
import { cacheDiagnosticKey } from "../cache_utils";
import DataLoader from "dataloader";
import {
  LoadRowOptions,
  LoadManyResult,
  ID,
  Data,
  SelectDataOptions,
  Context,
  Loader,
  LoaderFactory,
  PrimableLoader,
  DataOptions,
} from "../base";
import { loadRow, loadRows, performReadQuery } from "../ent";
import { mapWithConcurrency } from "../async_utils";
import * as clause from "../clause";
import { logEnabled, logIf } from "../logger";
import { getCombinedClause } from "../clause";

import {
  getLoader,
  InstrumentedDataLoader,
  createBoundedCacheMap,
  createLoaderCacheMap,
  getCustomLoader,
  getLoaderMaxBatchSize,
  getLoaderCacheMaxEntries,
} from "./loader";

const DEFAULT_CLAUSE_LOADER_CONCURRENCY = 10;
let clauseLoaderConcurrency = DEFAULT_CLAUSE_LOADER_CONCURRENCY;

export function setClauseLoaderConcurrency(limit: number) {
  if (!Number.isFinite(limit) || limit < 1) {
    clauseLoaderConcurrency = DEFAULT_CLAUSE_LOADER_CONCURRENCY;
    return;
  }
  clauseLoaderConcurrency = Math.floor(limit);
}

export { mapWithConcurrency };

// Generated reads, writes and conflict reloads use the same column metadata.
export function keyEq(
  options: Pick<ObjectLoaderOptions, "fieldExtensions"> | undefined,
  column: string,
  value: unknown,
): clause.Clause {
  const extension = options?.fieldExtensions?.get(column);
  return extension && value != null
    ? clause.ExtensionEq(column, value, extension)
    : clause.Eq(column, value);
}

// Extension equality can match distinct request keys to the same stored
// value (e.g. "A" and "a" for citext). Let PostgreSQL associate each row
// with its request position instead of comparing the values in JavaScript.
async function loadExtensionKeys<K, V>(
  options: ObjectLoaderOptions,
  extension: string,
  keys: K[],
  context?: Context,
): Promise<(V | null)[]> {
  const predicate = (key: K) =>
    getCombinedClause(options, clause.ExtensionEq(options.key, key, extension));
  if (keys.length === 1) {
    return [
      (await loadRow({
        ...options,
        context,
        clause: predicate(keys[0]),
      })) as V | null,
    ];
  }
  const result = new Array<V | null>(keys.length).fill(null);
  const values: any[] = [];
  const logValues: any[] = [];
  const queries = keys.map((key, index) => {
    const fragment = buildQueryData(
      {
        ...options,
        fields: [
          ...options.fields,
          {
            alias: '"ent.key.index"',
            expression: clause.Expression(String(index)),
          },
        ],
        clause: predicate(key),
      },
      values.length + 1,
    );
    values.push(...fragment.values);
    logValues.push(...fragment.logValues);
    return fragment.query;
  });
  const rows = await performReadQuery(
    queries.join(" UNION ALL "),
    values,
    logValues,
  );
  for (const row of rows) {
    const index = row["ent.key.index"];
    delete row["ent.key.index"];
    result[index] = row as V;
  }
  return result;
}

async function loadRowsForIDLoader<K, V = Data>(
  options: ObjectLoaderOptions,
  ids: K[],
  context?: Context,
) {
  const col = options.key;
  const typ = options.keyType || "uuid";
  const extension = options.fieldExtensions?.get(col);
  const singleID = ids[0];
  let keys = ids;
  let positions: Map<K, number | number[]> | undefined;
  // Extension keys use database equality and already carry their positions.
  // Ordinary keys need an array of positions only when an ID repeats.
  if (!extension && ids.length > 1) {
    positions = new Map();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const previous = positions.get(id);
      if (previous === undefined) {
        positions.set(id, i);
      } else if (typeof previous === "number") {
        positions.set(id, [previous, i]);
      } else {
        previous.push(i);
      }
    }
    if (positions.size < ids.length) {
      keys = Array.from(positions.keys());
    }
  }

  const batchSize = getLoaderMaxBatchSize();
  // Snapshot every chunk before awaiting the first query. Most calls fit
  // in one batch and can use the original array directly.
  let batches: K[][] | undefined;
  if (batchSize > 0 && keys.length > batchSize) {
    batches = [];
    for (let i = 0; i < keys.length; i += batchSize) {
      batches.push(keys.slice(i, i + batchSize));
    }
  }

  if (extension) {
    if (!batches) {
      return loadExtensionKeys<K, V>(options, extension, keys, context);
    }
    const rows: (V | null)[] = [];
    for (const batch of batches) {
      rows.push(
        ...(await loadExtensionKeys<K, V>(options, extension, batch, context)),
      );
    }
    return rows;
  }

  const result = new Array<V | null>(ids.length).fill(null);
  const batchCount = batches?.length ?? 1;
  for (let i = 0; i < batchCount; i++) {
    const batch = batches ? batches[i] : keys;
    const cls = getCombinedClause(options, clause.DBTypeIn(col, batch, typ));
    const rowOptions: LoadRowOptions = {
      ...options,
      clause: cls,
      context,
    };

    const rows = (await loadRows(rowOptions)) as V[];
    for (const row of rows) {
      const id = row[col];
      if (id === undefined) {
        throw new Error(
          `need to query for column ${col} when using an object loader because the query may not be sorted and we need the id to maintain sort order`,
        );
      }
      // A single key still needs the same equality check as Map (including NaN).
      const idx = positions
        ? positions.get(id)
        : id === singleID || Object.is(id, singleID)
          ? 0
          : undefined;
      if (idx === undefined) {
        throw new Error(
          `malformed query. got ${id} back but didn't query for it`,
        );
      }
      if (typeof idx === "number") {
        result[idx] = row;
      } else {
        for (const position of idx) {
          result[position] = row;
        }
      }
    }
  }
  return result;
}

async function loadRowsForClauseLoader<
  TQueryData extends Data = Data,
  TResultData extends Data = TQueryData,
  K = keyof TQueryData,
>(
  options: SelectDataOptions,
  clause: clause.Clause<TQueryData, K>,
  context?: Context,
): Promise<TResultData[]> {
  const rowOptions: LoadRowOptions = {
    ...options,
    // @ts-expect-error clause in LoadRowOptions doesn't take templatized version of Clause
    clause: getCombinedClause(options, clause, true),
    context,
  };

  return (await loadRows(rowOptions)) as TResultData[];
}

async function loadCountForClauseLoader<V extends Data = Data, K = keyof V>(
  options: SelectDataOptions,
  clause: clause.Clause<V, K>,
  context?: Context,
): Promise<number> {
  const rowOptions: LoadRowOptions = {
    ...options,
    // @ts-expect-error clause in LoadRowOptions doesn't take templatized version of Clause
    clause: getCombinedClause(options, clause, true),
    context,
  };

  const row = await loadRow({
    ...rowOptions,
    fields: ["count(*) as count"],
  });
  if (!row) {
    return 0;
  }
  return parseInt(row.count, 10);
}

// Do not evaluate a dynamic clause for diagnostics. Factories already require
// its instanceKey. For direct loaders without one, omit the logical ID rather
// than misrepresenting a function-object identity as a stable configuration.
function getBatchConfiguration(options: ObjectLoaderOptions) {
  if (typeof options.clause === "function" && !options.instanceKey) {
    return undefined;
  }
  return {
    key: options.key,
    keyType: options.keyType || "uuid",
    fields: getSelectFieldsKey(options.fields),
    alias: options.alias,
    fieldsAlias: options.fieldsAlias,
    disableFieldsAlias: options.disableFieldsAlias ?? false,
    disableDefaultOrderByAlias: options.disableDefaultOrderByAlias ?? false,
    clause:
      typeof options.clause === "function"
        ? options.instanceKey
        : (options.clause?.instanceKey() ?? options.instanceKey ?? ""),
  };
}

// Keep the settings in force when the ObjectLoader was constructed, even
// when the ID and clause paths first run at different times.
interface BatchOptions {
  context: Context;
  maxBatchSize: number;
  maxCacheEntries: number;
  logQueries: boolean;
}

function createDataLoader<TResultData extends Data>(
  options: ObjectLoaderOptions,
  batch: BatchOptions,
) {
  const loaderName = `objectLoader:${options.tableName}:${options.key}`;
  const loaderOptions: DataLoader.Options<ID, TResultData | null> = {
    maxBatchSize: batch.maxBatchSize,
    cacheMap: createLoaderCacheMap(
      options,
      batch.maxCacheEntries,
      batch.logQueries,
    ),
  };

  return new InstrumentedDataLoader<ID, TResultData | null>(
    loaderName,
    async (ids: ID[]) => {
      if (!ids.length) {
        return [];
      }

      // pass context along so ContextCache is primed alongside DataLoader caching
      return loadRowsForIDLoader<ID, TResultData>(options, ids, batch.context);
    },
    loaderOptions,
    {
      tableName: options.tableName,
      identity: () => getBatchConfiguration(options),
    },
  );
}

class clauseCacheMap<
  TQueryData extends Data = Data,
  K = keyof TQueryData,
  V = any,
> implements DataLoader.CacheMap<clause.Clause<TQueryData, K>, Promise<V>>
{
  private m = new Map<string, Promise<V>>();

  constructor(
    private options: DataOptions,
    private count?: boolean,
  ) {}

  get(key: clause.Clause<TQueryData, K>) {
    const key2 = key.instanceKey();
    const ret = this.m.get(key2);
    if (ret) {
      logIf("cache", () => ({
        "dataloader-cache-hit": cacheDiagnosticKey(
          key2 + (this.count ? ":count" : ""),
        ),
        tableName: this.options.tableName,
      }));
    }
    return ret;
  }

  set(key: clause.Clause<TQueryData, K>, value: Promise<V>) {
    return this.m.set(key.instanceKey(), value);
  }

  delete(key: clause.Clause<TQueryData, K>) {
    return this.m.delete(key.instanceKey());
  }

  clear() {
    return this.m.clear();
  }
}

function createClauseCacheMap<
  TQueryData extends Data = Data,
  K = keyof TQueryData,
  V = any,
>(options: DataOptions, count?: boolean, maxEntries?: number) {
  return createBoundedCacheMap(
    new clauseCacheMap<TQueryData, K, V>(options, count),
    (key) => key.instanceKey(),
    maxEntries,
  ) as DataLoader.CacheMap<clause.Clause<TQueryData, K>, Promise<V>>;
}

function createClauseDataLoader<
  TQueryData extends Data = Data,
  TResultData extends Data = TQueryData,
  K = keyof TQueryData,
>(options: SelectDataOptions, batch: BatchOptions) {
  const loaderName = `objectLoader:clause:${options.tableName}`;
  return new InstrumentedDataLoader(
    loaderName,
    async (clauses: clause.Clause<TQueryData, K>[]) => {
      if (!clauses.length) {
        return [];
      }
      return mapWithConcurrency(
        clauses,
        clauseLoaderConcurrency,
        (clauseItem) =>
          loadRowsForClauseLoader<TQueryData, TResultData, K>(
            options,
            clauseItem,
            batch.context,
          ),
      );
    },
    {
      cacheMap: createClauseCacheMap<TQueryData, K, TResultData[]>(
        options,
        false,
        batch.maxCacheEntries,
      ),
      maxBatchSize: batch.maxBatchSize,
    },
    {
      tableName: options.tableName,
      cacheKeyFn: (key) => key.instanceKey(),
      identity: () => getBatchConfiguration(options),
    },
  );
}

function createClauseCountDataLoader<V extends Data = Data, K = keyof V>(
  options: SelectDataOptions,
  context?: Context,
) {
  const loaderName = `objectLoader:count:${options.tableName}`;
  return new InstrumentedDataLoader(
    loaderName,
    async (clauses: clause.Clause<V, K>[]) => {
      if (!clauses.length) {
        return [];
      }
      return mapWithConcurrency(
        clauses,
        clauseLoaderConcurrency,
        (clauseItem) => loadCountForClauseLoader(options, clauseItem, context),
      );
    },
    {
      cacheMap: createClauseCacheMap<V, K, number>(options, true),
      maxBatchSize: getLoaderMaxBatchSize(),
    },
    {
      tableName: options.tableName,
      cacheKeyFn: (key) => `${key.instanceKey()}:count`,
      identity: () => getBatchConfiguration(options),
    },
  );
}

export class ObjectLoader<
  TQueryData extends Data = Data,
  TResultData extends Data = TQueryData,
  K = keyof TQueryData,
> implements
    Loader<ID, TResultData | null>,
    Loader<clause.Clause<TQueryData, K>, TResultData[] | null>
{
  protected readonly read = readVersion();
  private readonly batch?: BatchOptions;
  private idBatch?: DataLoader<ID, TResultData | null>;
  private clauseBatch?: DataLoader<
    clause.Clause<TQueryData, K>,
    TResultData[]
  >;

  private primedLoaders:
    | Map<string, PrimableLoader<ID, TResultData | null>>
    | undefined;

  constructor(
    private options: ObjectLoaderOptions,
    public context?: Context,
    private toPrime?: ObjectLoaderFactory<TResultData>[],
  ) {
    if (options.key === undefined) {
      console.trace();
    }
    if (context) {
      this.batch = {
        context,
        maxBatchSize: getLoaderMaxBatchSize(),
        maxCacheEntries: getLoaderCacheMaxEntries(),
        logQueries: logEnabled("query"),
      };
    }
  }

  private get idLoader() {
    if (this.batch) {
      this.idBatch ??= createDataLoader<TResultData>(this.options, this.batch);
    }
    return this.idBatch;
  }

  private get clauseLoader() {
    if (this.batch) {
      this.clauseBatch ??= createClauseDataLoader<TQueryData, TResultData, K>(
        this.options,
        this.batch,
      );
    }
    return this.clauseBatch;
  }

  getOptions(): SelectDataOptions {
    return this.options;
  }

  // Consume the factory list on the first ID lookup. It can be populated
  // after construction, including by factories that refer to each other.
  private memoizedInitPrime() {
    if (!this.toPrime) {
      return;
    }
    if (!this.toPrime.length || !this.context) {
      this.toPrime = undefined;
      return;
    }
    const primedLoaders = new Map();
    this.toPrime.forEach((prime) => {
      const l2 = prime.createLoader(this.context);
      if ((l2 as PrimableLoader<ID, TResultData | null>).prime === undefined) {
        return;
      }

      primedLoaders.set(prime.options.key, l2);
    });
    this.primedLoaders = primedLoaders;
    this.toPrime = undefined;
  }

  async load(key: ID): Promise<TResultData | null>;
  async load(key: clause.Clause<TQueryData, K>): Promise<TResultData[] | null>;
  async load(
    key: clause.Clause<TQueryData, K> | ID,
  ): Promise<TResultData | TResultData[] | null> {
    assertReader(this.read);
    if (typeof key === "string" || typeof key === "number") {
      return this.loadID(key);
    }

    return this.loadClause(key);
  }

  // Generated unique lookups supply an application value, never a Clause.
  // JSON keys require field formatting and database equality. The ID batch
  // loader indexes by JS identity and cannot match a decoded document.
  async loadUnique(key: any, field?: Field): Promise<TResultData | null> {
    assertReader(this.read);
    const storage = jsonStorage(field);
    if (!field || !storage) {
      return this.loadID(key);
    }
    if (key == null || (field.valid && !(await field.valid(key)))) {
      return null;
    }
    const value = field.format ? await field.format(key) : key;
    const predicate = clause.Eq(this.options.key, {
      value: () => value,
      logValue: () => field.logValue(value),
    }, undefined, storage);
    return loadRow({
      ...this.options,
      clause: getCombinedClause(this.options, predicate),
      context: this.context,
    }) as Promise<TResultData | null>;
  }

  private async loadID(key: ID): Promise<TResultData | null> {
    // simple case. we get parallelization etc
    if (this.idLoader) {
      const version = getContextCache(this.context)?.queryCacheVersion;
      this.memoizedInitPrime();
      // prime the result if we got primable loaders
      const result = await this.idLoader.load(key);
      if (
        result &&
        this.primedLoaders &&
        version === getContextCache(this.context)?.queryCacheVersion
      ) {
        for (const [key, loader] of this.primedLoaders) {
          const value = result[key];
          if (value !== undefined) {
            loader.prime(result);
          }
        }
      }

      return result;
    }

    const cls = getCombinedClause(
      this.options,
      keyEq(this.options, this.options.key, key),
    );
    const rowOptions: LoadRowOptions = {
      ...this.options,
      clause: cls,
      context: this.context,
    };
    return loadRow(rowOptions) as Promise<TResultData | null>;
  }

  private async loadClause(
    key: clause.Clause<TQueryData, K>,
  ): Promise<TResultData[] | null> {
    const loader = this.clauseLoader;
    if (loader) {
      return loader.load(key);
    }
    return loadRowsForClauseLoader(this.options, key, this.context);
  }

  clearAll() {
    this.idBatch?.clearAll();
    this.clauseBatch?.clearAll();
  }
  async loadMany(keys: ID[]): Promise<LoadManyResult<TResultData | null>>;
  async loadMany(
    keys: clause.Clause<TQueryData, K>[],
  ): Promise<LoadManyResult<TResultData[] | null>>;
  async loadMany(
    keys: ID[] | clause.Clause<TQueryData, K>[],
  ): Promise<LoadManyResult<TResultData | TResultData[] | null>> {
    assertReader(this.read);
    if (!keys.length) {
      return [];
    }

    if (typeof keys[0] === "string" || typeof keys[0] === "number") {
      return this.loadIDMany(keys as ID[]);
    }

    return this.loadClauseMany(keys as clause.Clause<TQueryData, K>[]);
  }

  private loadIDMany(keys: ID[]): Promise<LoadManyResult<TResultData | null>> {
    const loader = this.idLoader;
    if (loader) {
      return loader.loadMany(keys);
    }

    return loadRowsForIDLoader(this.options, keys, this.context);
  }

  private async loadClauseMany(
    keys: clause.Clause<TQueryData, K>[],
  ): Promise<LoadManyResult<TResultData[] | null>> {
    const loader = this.clauseLoader;
    if (loader) {
      return loader.loadMany(keys);
    }

    return mapWithConcurrency(keys, clauseLoaderConcurrency, (key) =>
      loadRowsForClauseLoader<TQueryData, TResultData, K>(
        this.options,
        key,
        this.context,
      ),
    );
  }

  prime(data: TResultData) {
    assertReader(this.read);
    this.idLoader?.prime(data[this.options.key], data);
  }

  // prime this loader and any other loaders it's aware of
  primeAll(data: TResultData) {
    assertReader(this.read);
    this.prime(data);
    if (this.primedLoaders) {
      for (const [key, loader] of this.primedLoaders) {
        const value = data[key];
        if (value !== undefined) {
          loader.prime(data);
        }
      }
    }
  }
}

export class ObjectCountLoader<V extends Data = Data, K = keyof V>
  implements Loader<clause.Clause<V, K>, number>
{
  protected readonly read = readVersion();
  private loader: DataLoader<clause.Clause<V, K>, number> | null;

  constructor(
    private options: ObjectLoaderOptions,
    public context?: Context,
  ) {
    if (context) {
      this.loader = createClauseCountDataLoader(options, context);
    }
  }

  getOptions(): SelectDataOptions {
    return this.options;
  }

  async load(key: clause.Clause<V, K>): Promise<number> {
    assertReader(this.read);
    if (this.loader) {
      return this.loader.load(key);
    }
    return loadCountForClauseLoader(this.options, key, this.context);
  }

  clearAll() {
    this.loader && this.loader.clearAll();
  }

  async loadMany(keys: clause.Clause<V, K>[]): Promise<LoadManyResult<number>> {
    assertReader(this.read);
    if (!keys.length) {
      return [];
    }
    if (this.loader) {
      return this.loader.loadMany(keys);
    }

    return mapWithConcurrency(keys, clauseLoaderConcurrency, (key) =>
      loadCountForClauseLoader(this.options, key, this.context),
    );
  }
}

export interface ObjectLoaderOptions extends SelectDataOptions {
  // Maps scalar extension columns in primary and unique keys to their extension names.
  fieldExtensions?: ReadonlyMap<string, string>;
  // Identifies equivalent dynamic clauses across loader instances. Required by
  // factories; direct loaders without it omit loaderId from batch metrics.
  instanceKey?: string;
}

// NOTE: if not querying for all columns
// have to query for the id field as one of the fields
// because it's used to maintain sort order of the queried ids
export class ObjectLoaderFactory<V extends Data = Data>
  implements
    LoaderFactory<ID, V | null>,
    LoaderFactory<clause.Clause<V>, V[] | null>
{
  name: string;
  private toPrime: ObjectLoaderFactory<V>[] = [];

  constructor(public options: ObjectLoaderOptions) {
    let instanceKey = options.instanceKey || "";
    if (typeof this.options.clause === "function") {
      if (!options.instanceKey) {
        throw new Error(
          `need to pass an instanceKey to ObjectLoader if clause is a function`,
        );
      }
    } else if (this.options.clause) {
      instanceKey = this.options.clause.instanceKey();
    }
    const extension = options.fieldExtensions?.get(options.key);
    this.name = `${options.tableName}:${options.key}:${instanceKey}`;
    if (extension) {
      this.name += `:extension:${extension}`;
    }
  }

  createLoader(context?: Context): ObjectLoader<V> {
    return getLoader(
      this,
      () => {
        return new ObjectLoader(this.options, context, this.toPrime);
      },
      context,
    ) as ObjectLoader<V>;
  }

  createTypedLoader<
    TQueryData extends Data = Data,
    TResultData extends Data = Data,
    K = keyof TQueryData,
  >(context?: Context): ObjectLoader<TQueryData, TResultData, K> {
    const loader = this.createLoader(context);
    return loader as unknown as ObjectLoader<TQueryData, TResultData, K>;
  }

  createCountLoader<K = keyof V>(context?: Context): ObjectCountLoader<V, K> {
    return getCustomLoader(
      `${this.name}:count_loader`,
      () => {
        return new ObjectCountLoader(this.options, context);
      },
      context,
    ) as ObjectCountLoader<V, K>;
  }

  // keep track of loaders to prime. needs to be done not in the constructor
  // because there's usually self references here
  addToPrime(factory: ObjectLoaderFactory<V>): this {
    this.toPrime.push(factory);
    return this;
  }
}
