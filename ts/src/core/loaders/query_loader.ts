import { assertReader, readVersion } from "../transaction_context";
import { getContextCache } from "../context";
import DataLoader from "dataloader";
import {
  Context,
  Data,
  EdgeQueryableDataOptions,
  Loader,
  LoaderFactory,
  SelectBaseDataOptions,
} from "../base";
import * as clause from "../clause";
import {
  buildGroupQuery,
  getDefaultLimit,
  loadRows,
  performReadQuery,
} from "../ent";
import {
  getOrderByKey,
  getSelectFieldsKey,
  OrderBy,
  orderByHasExpressions,
} from "../query_impl";
import {
  createLoaderCacheMap,
  InstrumentedDataLoader,
  getCustomLoader,
  getLoaderMaxBatchSize,
} from "./loader";
import type { ObjectLoader, ObjectLoaderFactory } from "./object_loader";

function getOrderByLocal(
  options: QueryOptions,
  queryOptions?: EdgeQueryableDataOptions,
): OrderBy {
  return (
    options.orderby ??
    queryOptions?.orderby ?? [
      {
        column: "created_at",
        direction: "DESC",
      },
    ]
  );
}

async function simpleCase<K extends any>(
  options: QueryOptions,
  id: K,
  queryOptions?: EdgeQueryableDataOptions,
  context?: Context,
) {
  let cls: clause.Clause;
  if (options.groupCol) {
    cls = clause.Eq(options.groupCol, id);
    if (options.clause) {
      cls = clause.And(cls, options.clause);
    }
  } else if (options.clause) {
    cls = options.clause;
  } else {
    throw new Error(`need options.groupCol or options.clause`);
  }
  if (queryOptions?.clause) {
    // TODO does this one need a getCombinedClause check??
    cls = clause.And(cls, queryOptions.clause);
  }

  return loadRows({
    ...options,
    clause: cls,
    orderby: getOrderByLocal(options, queryOptions),
    limit: queryOptions?.limit || getDefaultLimit(),
    context,
  });
}

function createLoader<K extends any>(
  options: QueryOptions,
  queryOptions?: EdgeQueryableDataOptions,
  context?: Context,
  cacheIdentity?: string,
): DataLoader<K, Data[]> {
  const loaderName = options.groupCol
    ? `queryLoader:${options.tableName}:${options.groupCol}`
    : options.clause
      ? `queryLoader:${options.tableName}:clause`
      : `queryLoader:${options.tableName}`;
  const loaderOptions: DataLoader.Options<K, Data[]> = {
    maxBatchSize: getLoaderMaxBatchSize(),
    cacheMap: createLoaderCacheMap(options),
  };

  return new InstrumentedDataLoader(
    loaderName,
    async (keys: K[]) => {
      if (!keys.length) {
        return [];
      }

      // keep query simple if we're only fetching for one id
      // or can't group because no groupCol...
      if (keys.length == 1 || !options.groupCol) {
        const rows = await simpleCase(options, keys[0], queryOptions, context);
        return [rows];
      }

      let m = new Map<K, number>();
      let result: Data[][] = [];
      for (let i = 0; i < keys.length; i++) {
        result.push([]);
        // store the index....
        m.set(keys[i], i);
      }

      const col = options.groupCol;
      const effectiveOrderBy = getOrderByLocal(options, queryOptions);
      if (orderByHasExpressions(effectiveOrderBy)) {
        throw new Error(
          "grouped query loaders do not support computed order expressions",
        );
      }
      let extraClause: clause.Clause | undefined;
      if (options.clause && queryOptions?.clause) {
        extraClause = clause.And(options.clause, queryOptions.clause);
      } else if (options.clause) {
        extraClause = options.clause;
      } else if (queryOptions?.clause) {
        extraClause = queryOptions.clause;
      }

      const [query, cls2] = buildGroupQuery({
        tableName: options.tableName,
        fields: options.fields,
        values: keys,
        orderby: effectiveOrderBy,
        limit: queryOptions?.limit || getDefaultLimit(),
        groupColumn: col,
        clause: extraClause,
      });

      const rows = await performReadQuery(
        query,
        cls2.values(),
        cls2.logValues(),
      );
      for (const row of rows) {
        const srcID = row[col];
        const idx = m.get(srcID);
        delete row.row_num;
        if (idx === undefined) {
          throw new Error(
            `malformed query. got ${srcID} back but didn't query for it`,
          );
        }
        result[idx].push(row);
      }
      return result;
    },
    loaderOptions,
    {
      tableName: options.tableName,
      identity: () => ({
        cacheIdentity,
        fields: getSelectFieldsKey(options.fields),
        baseClause: options.clause?.instanceKey(),
        clause: queryOptions?.clause?.instanceKey(),
        limit: queryOptions?.limit || getDefaultLimit(),
        orderby: getOrderByKey(getOrderByLocal(options, queryOptions)),
        disableTransformations: queryOptions?.disableTransformations ?? false,
      }),
    },
  );
}

abstract class QueryLoaderBase {
  protected readonly read = readVersion();
  // Undefined until the first lookup. Null means no loaders need priming.
  private primedLoaders?: Map<string, ObjectLoader> | null;

  constructor(
    protected options: QueryOptions,
    protected queryOptions?: EdgeQueryableDataOptions,
    public context?: Context,
  ) {}

  protected initPrime() {
    if (this.primedLoaders !== undefined) {
      return;
    }
    let loaders: Map<string, ObjectLoader> | null = null;
    if (this.context && this.options.toPrime) {
      for (const factory of this.options.toPrime) {
        const loader = factory.createLoader(this.context);
        if (loader.prime !== undefined) {
          loaders ??= new Map();
          loaders.set(factory.options.key, loader);
        }
      }
    }
    // Only mark initialization complete once all the factories succeed.
    this.primedLoaders = loaders;
  }

  protected primeRows(rows: Data[]) {
    if (!this.primedLoaders) {
      return;
    }
    for (const row of rows) {
      for (const [key, loader] of this.primedLoaders) {
        if (row[key] !== undefined) {
          loader.prime(row);
        }
      }
    }
  }
}

class QueryDirectLoader<K>
  extends QueryLoaderBase
  implements Loader<K, Data[]>
{
  async load(id: K): Promise<Data[]> {
    assertReader(this.read);
    const version = getContextCache(this.context)?.queryCacheVersion;
    const rows = await simpleCase(
      this.options,
      id,
      this.queryOptions,
      this.context,
    );
    if (this.context && version === getContextCache(this.context)?.queryCacheVersion) {
      this.initPrime();
      this.primeRows(rows);
    }
    return rows;
  }

  clearAll() {}
}

class QueryLoader<K> extends QueryLoaderBase implements Loader<K, Data[]> {
  private loader?: DataLoader<K, Data[]>;

  constructor(
    options: QueryOptions,
    context?: Context,
    queryOptions?: EdgeQueryableDataOptions,
    cacheIdentity?: string,
  ) {
    super(options, queryOptions, context);
    if (context) {
      this.loader = createLoader(options, queryOptions, context, cacheIdentity);
    }
  }

  async load(id: K): Promise<Data[]> {
    assertReader(this.read);
    if (this.loader) {
      const version = getContextCache(this.context)?.queryCacheVersion;
      this.initPrime();
      const rows = await this.loader.load(id);
      if (version === getContextCache(this.context)?.queryCacheVersion) {
        this.primeRows(rows);
      }
      return rows;
    }

    return simpleCase(this.options, id, this.queryOptions, this.context);
  }

  clearAll() {
    this.loader?.clearAll();
  }
}

interface QueryOptions {
  fields: SelectBaseDataOptions["fields"];
  tableName: string; // or function for assoc_edge. come back to it
  // if provided, we'll group queries to the database via this key and this will be the unique id we're querying for
  // using window functions or not
  groupCol?: string;
  // will be combined with groupCol to make a simple or complex query
  // if no groupCol, this is required
  // if no clause and groupCol, we'll just use groupCol to make the query
  clause?: clause.Clause;
  // order by
  orderby?: OrderBy;

  // if provided, will be used to prime data in this object...
  toPrime?: ObjectLoaderFactory<Data>[];
}

export class QueryLoaderFactory<K extends any>
  implements LoaderFactory<K, Data[]>
{
  name: string;
  constructor(private options: QueryOptions) {
    if (options.groupCol) {
      this.name = `queryLoader:${options.tableName}:${options.groupCol}`;
    } else if (options.clause) {
      this.name = `queryLoader:${
        options.tableName
      }:${options.clause.instanceKey()}`;
    } else {
      throw new Error(
        `must pass at least one of groupCol and clause to QueryLoaderFactory`,
      );
    }
  }

  createLoader(context?: Context) {
    return this.createConfigurableLoader({}, context);
  }

  createConfigurableLoader(
    options: EdgeQueryableDataOptions,
    context?: Context,
  ) {
    return QueryLoaderFactory.createConfigurableLoader(
      this.name,
      this.options,
      options,
      context,
    );
  }

  static createConfigurableLoader(
    name: string,
    queryOptions: QueryOptions,
    options: EdgeQueryableDataOptions,
    context?: Context,
  ) {
    if (!context) {
      return new QueryDirectLoader(queryOptions, options, context);
    }

    // A generated query name alone cannot identify the caller's filters.
    const key = JSON.stringify({
      name,
      table: queryOptions.tableName,
      groupCol: queryOptions.groupCol,
      fields: getSelectFieldsKey(queryOptions.fields),
      baseClause: queryOptions.clause?.instanceKey(),
      clause: options.clause?.instanceKey(),
      limit: options.limit || getDefaultLimit(),
      orderby: getOrderByKey(getOrderByLocal(queryOptions, options)),
      disableTransformations: options.disableTransformations ?? false,
      prime: queryOptions.toPrime?.map((factory) => factory.name),
    });
    if (options.clause) {
      return getCustomLoader(
        key,
        () => new QueryDirectLoader(queryOptions, options, context),
        context,
      );
    }

    return getCustomLoader(
      key,
      () => new QueryLoader(queryOptions, context, options, key),
      context,
    );
  }
}
