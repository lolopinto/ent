import { assertReader, readVersion } from "../transaction_context";
import { getContextCache } from "../context";
import DataLoader from "dataloader";
import {
  Context,
  EdgeQueryableDataOptions,
  ID,
  Loader,
  LoaderFactory,
} from "../base";
import * as clause from "../clause";
import {
  AssocEdge,
  AssocEdgeConstructor,
  AssocEdgeData,
  buildGroupQuery,
  getDefaultLimit,
  getEdgeClauseAndFields,
  loadCustomEdges,
  loadEdgeData,
  loadEdgeForID2,
  loadTwoWayEdges,
  performReadQuery,
} from "../ent";
import { referenceKey } from "../cache_utils";
import { memoizeNoArgs } from "../memoize";
import { getOrderByKey, OrderBy } from "../query_impl";
import {
  createLoaderCacheMap,
  InstrumentedDataLoader,
  getCustomLoader,
  getLoaderMaxBatchSize,
} from "./loader";

function getDefaultOrderBy(): OrderBy {
  return [
    {
      column: "time",
      direction: "DESC",
    },
  ];
}

function getEffectiveOptions(
  options: EdgeQueryableDataOptions,
): EdgeQueryableDataOptions {
  return {
    ...options,
    orderby: options.orderby ?? getDefaultOrderBy(),
    limit: options.limit || getDefaultLimit(),
    disableTransformations: options.disableTransformations ?? false,
  };
}

function getBatchConfiguration(options: EdgeQueryableDataOptions = {}) {
  const effective = getEffectiveOptions(options);
  return {
    limit: effective.limit,
    orderby: getOrderByKey(effective.orderby ?? getDefaultOrderBy()),
    disableTransformations: effective.disableTransformations,
    clause: effective.clause?.instanceKey(),
  };
}

function createLoader<T extends AssocEdge>(
  options: EdgeQueryableDataOptions,
  edgeType: string,
  edgeCtr: AssocEdgeConstructor<T>,
  edgeData: AssocEdgeData,
  context?: Context,
) {
  const loaderName = `assocEdgeLoader:${edgeType}`;
  const loaderOptions: DataLoader.Options<ID, T[]> = {
    maxBatchSize: getLoaderMaxBatchSize(),
    cacheMap: createLoaderCacheMap({
      tableName: edgeData.edgeTable,
    }),
  };

  return new InstrumentedDataLoader(
    loaderName,
    async (keys: ID[]) => {
      if (keys.length === 1) {
        // 1 key, just be simple and move on
        // same as AssocDirectEdgeLoader
        const r = await loadCustomEdges({
          id1: keys[0],
          edgeType: edgeType,
          queryOptions: options,
          context,
          ctr: edgeCtr,
        });
        return [r];
      }

      let m = new Map<ID, number>();
      let result: T[][] = [];
      for (let i = 0; i < keys.length; i++) {
        result.push([]);
        // store the index....
        m.set(keys[i], i);
      }

      const orderby = options.orderby ?? getDefaultOrderBy();
      // TODO defaultEdgeQueryOptions
      const limit = options.limit || getDefaultLimit();

      const tableName = edgeData.edgeTable;
      const { cls: cls1, fields } = getEdgeClauseAndFields(
        clause.Eq("edge_type", edgeType),
        {
          queryOptions: options,
        },
      );
      const [query, cls] = buildGroupQuery({
        tableName: tableName,
        fields,
        values: keys,
        orderby,
        limit,
        groupColumn: "id1",
        clause: cls1,
      });

      const rows = await performReadQuery(query, cls.values(), cls.logValues());
      for (const row of rows) {
        const srcID = row.id1;
        const idx = m.get(srcID);
        delete row.row_num;
        if (idx === undefined) {
          throw new Error(
            `malformed query. got ${srcID} back but didn't query for it`,
          );
        }
        result[idx].push(new edgeCtr(row));
      }
      return result;
    },
    loaderOptions,
    {
      tableName: edgeData.edgeTable,
      identity: () => getBatchConfiguration(options),
    },
  );
}

export interface AssocLoader<T extends AssocEdge> extends Loader<ID, T[]> {
  loadEdgeForID2(id: ID, id2: ID): Promise<T | undefined>;

  loadTwoWay(id: ID): Promise<T[]>;
}

export class AssocEdgeLoader<T extends AssocEdge> implements Loader<ID, T[]> {
  protected readonly read = readVersion();
  private loaderFn: () => Promise<DataLoader<ID, T[]>>;
  private loader: DataLoader<ID, T[]> | undefined;
  constructor(
    private edgeType: string,
    private edgeCtr: AssocEdgeConstructor<T>,
    private options: EdgeQueryableDataOptions,
    public context: Context,
  ) {
    this.loaderFn = memoizeNoArgs(this.getLoader.bind(this));
  }

  private async getLoader() {
    const edgeData = await loadEdgeData(this.edgeType);
    if (!edgeData) {
      throw new Error(`error loading edge data for ${this.edgeType}`);
    }
    this.loader = createLoader(
      this.options,
      this.edgeType,
      this.edgeCtr,
      edgeData,
      this.context,
    );
    return this.loader;
  }

  async load(id: ID): Promise<T[]> {
    assertReader(this.read);
    const loader = await this.loaderFn();
    return loader.load(id);
  }

  async loadTwoWay(id: ID): Promise<T[]> {
    assertReader(this.read);
    return loadTwoWayEdges({
      ctr: this.edgeCtr,
      id1: id,
      edgeType: this.edgeType,
      context: this.context,
      queryOptions: this.options,
    });
  }

  async loadEdgeForID2(id: ID, id2: ID) {
    assertReader(this.read);
    return loadEdgeForID2({
      id1: id,
      edgeType: this.edgeType,
      id2,
      context: this.context,
      ctr: this.edgeCtr,
      queryOptions: this.options,
    });
  }

  clearAll() {
    this.loader && this.loader.clearAll();
  }
}

export class AssocDirectEdgeLoader<T extends AssocEdge>
  implements Loader<ID, T[]>
{
  protected readonly read = readVersion();
  private loader: DataLoader<ID, T[]> | undefined;
  private loaderFn: (() => Promise<DataLoader<ID, T[]>>) | undefined;
  private version?: number;
  constructor(
    private edgeType: string,
    private edgeCtr: AssocEdgeConstructor<T>,
    private options?: EdgeQueryableDataOptions,
    public context?: Context,
  ) {
    if (this.context) {
      this.loaderFn = memoizeNoArgs(this.getLoader.bind(this));
    }
  }

  private async getLoader() {
    if (this.loader) {
      return this.loader;
    }
    const edgeData = await loadEdgeData(this.edgeType);
    if (!edgeData) {
      throw new Error(`error loading edge data for ${this.edgeType}`);
    }
    const loaderName = `assocDirectEdgeLoader:${this.edgeType}`;
    this.loader = new InstrumentedDataLoader(
      loaderName,
      async (keys: ID[]) => {
        return Promise.all(
          keys.map((id) =>
            loadCustomEdges({
              id1: id,
              edgeType: this.edgeType,
              context: this.context,
              queryOptions: this.options,
              ctr: this.edgeCtr,
            }),
          ),
        );
      },
      {
        maxBatchSize: getLoaderMaxBatchSize(),
        cacheMap: createLoaderCacheMap({
          tableName: edgeData.edgeTable,
        }),
      },
      {
        tableName: edgeData.edgeTable,
        identity: () => getBatchConfiguration(this.options),
      },
    );
    return this.loader;
  }

  async load(id: ID) {
    assertReader(this.read);
    if (this.loaderFn) {
      const loader = await this.loaderFn();
      // Direct loaders are not in the context registry. A caller may keep
      // one across a write or reset, including after a filtered read.
      const version = getContextCache(this.context)?.queryCacheVersion;
      if (this.version !== version) {
        loader.clearAll();
        this.version = version;
      }
      return loader.load(id);
    }
    return loadCustomEdges({
      id1: id,
      edgeType: this.edgeType,
      context: this.context,
      queryOptions: this.options,
      ctr: this.edgeCtr,
    });
  }

  async loadTwoWay(id: ID): Promise<T[]> {
    assertReader(this.read);
    return loadTwoWayEdges({
      ctr: this.edgeCtr,
      id1: id,
      edgeType: this.edgeType,
      context: this.context,
      queryOptions: this.options,
    });
  }

  async loadEdgeForID2(id: ID, id2: ID) {
    assertReader(this.read);
    return loadEdgeForID2({
      id1: id,
      edgeType: this.edgeType,
      id2,
      context: this.context,
      queryOptions: this.options,
      ctr: this.edgeCtr,
    });
  }

  clearAll() {
    this.loader && this.loader.clearAll();
  }
}

export class AssocEdgeLoaderFactory<T extends AssocEdge>
  implements LoaderFactory<ID, T[]>
{
  name: string;

  constructor(
    private edgeType: string,
    private edgeCtr: AssocEdgeConstructor<T> | (() => AssocEdgeConstructor<T>),
  ) {
    this.name = `assocEdgeLoader:${edgeType}`;
  }

  createLoader(context?: Context) {
    return this.createConfigurableLoader({}, context);
  }

  private isConstructor(
    edgeCtr: AssocEdgeConstructor<T> | (() => AssocEdgeConstructor<T>),
  ): edgeCtr is AssocEdgeConstructor<T> {
    return (
      edgeCtr.prototype &&
      edgeCtr.prototype.constructor &&
      edgeCtr.prototype.constructor.name.length > 0
    );
  }

  createConfigurableLoader(
    options: EdgeQueryableDataOptions,
    context?: Context,
  ): AssocLoader<T> {
    let edgeCtr = this.edgeCtr;
    // in generated code, the edge is not necessarily defined at the time of loading
    // so we call this as follows:
    // const loader = new AssocEdgeLoaderFactory(EdgeType.Foo, ()=>DerivedEdgeClass);
    if (!this.isConstructor(edgeCtr)) {
      edgeCtr = edgeCtr();
    }
    const ctr = edgeCtr;
    if (options.clause || !context) {
      return new AssocDirectEdgeLoader(this.edgeType, ctr, options, context);
    }

    // This loader caches constructed edges, so the constructor matters.
    const effectiveOptions = getEffectiveOptions(options);
    const key = JSON.stringify({
      name: this.name,
      constructor: referenceKey(ctr),
      ...getBatchConfiguration(effectiveOptions),
    });
    return getCustomLoader(
      key,
      () => new AssocEdgeLoader(this.edgeType, ctr, effectiveOptions, context),
      context,
    ) as AssocLoader<T>;
  }
}
