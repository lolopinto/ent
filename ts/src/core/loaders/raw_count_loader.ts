import DataLoader from "dataloader";
import {
  ID,
  Context,
  Loader,
  LoaderFactory,
  SelectBaseDataOptions,
} from "../base";
import { loadRow, performRawQuery } from "../ent";
import { buildQueryData } from "../query_impl";
import DB, { Dialect } from "../db";
import * as clause from "../clause";
import {
  createLoaderCacheMap,
  InstrumentedDataLoader,
  getLoader,
  getLoaderMaxBatchSize,
} from "./loader";

interface QueryCountOptions {
  tableName: string;

  // must provide at least one or both of these
  // if groupCol provided, we can do group by queries for multiple
  // if not, can't group. similar philosophy to QueryLoader
  groupCol?: string;
  // Enables a typed VALUES list for large PostgreSQL batches.
  groupColType?: string;
  clause?: clause.Clause;
}

async function simpleCase<K extends any>(
  options: QueryCountOptions,
  key: K,
  context?: Context,
) {
  let cls: clause.Clause;
  if (options.groupCol && options.clause) {
    cls = clause.And(clause.Eq(options.groupCol, key), options.clause);
  } else if (options.groupCol) {
    cls = clause.Eq(options.groupCol, key);
  } else if (options.clause) {
    cls = options.clause;
  } else {
    throw new Error(`need options.groupCol or options.clause`);
  }

  const row = await loadRow({
    ...options,
    // sqlite needs as count otherwise it returns count(1)
    fields: ["count(1) as count"],
    clause: cls,
    context,
  });
  return [parseInt(row?.count, 10) || 0];
}

export function createCountDataLoader<K extends any>(
  options: QueryCountOptions,
  context?: Context,
) {
  const loaderName = options.groupCol
    ? `rawCountLoader:${options.tableName}:${options.groupCol}`
    : options.clause
      ? `rawCountLoader:${options.tableName}:clause`
      : `rawCountLoader:${options.tableName}`;
  const loaderOptions: DataLoader.Options<K, number> = {
    // SQLite binds the input keys twice. Leave room for the shared filter.
    maxBatchSize:
      DB.getDialect() === Dialect.SQLite
        ? Math.min(getLoaderMaxBatchSize(), 400)
        : getLoaderMaxBatchSize(),
    cacheMap: createLoaderCacheMap(options),
  };

  return new InstrumentedDataLoader(
    loaderName,
    async (keys: K[]) => {
      if (!keys.length) {
        return [];
      }

      // keep query simple if we're only fetching for one id
      if (keys.length == 1 || !options.groupCol) {
        return simpleCase(options, keys[0], context);
      }

      let cls: clause.Clause = new clause.inClause(
        options.groupCol,
        keys,
        options.groupColType ?? null,
      );
      if (options.clause) {
        cls = clause.And(cls, options.clause);
      }

      // Let the database match each group to every equivalent input. The
      // returned spelling alone cannot tell us which keys compare equal.
      const grouped = buildQueryData({
        tableName: options.tableName,
        fields: ["count(1) as count", `${options.groupCol} as group_key`],
        groupby: options.groupCol,
        clause: cls,
      });
      // The IN predicate above gives PostgreSQL the column type before the
      // same parameters appear in VALUES. SQLite uses positional bindings.
      const postgres = DB.getDialect() === Dialect.Postgres;
      const inputs = keys.map(
        (_, i) => `(${i}, ${postgres ? "$" + (i + 1) : "?"})`,
      );
      const sql =
        `WITH __ent_counts AS (${grouped.query}), ` +
        `__ent_inputs(pos, input_key) AS (VALUES ${inputs.join(", ")}) ` +
        "SELECT pos, count FROM __ent_counts JOIN __ent_inputs ON group_key = input_key";
      const bind = (values: any[]) =>
        postgres ? values : values.concat(values.slice(0, keys.length));
      const rows = await performRawQuery(
        sql,
        bind(grouped.values),
        bind(grouped.logValues),
      );
      const counts = new Array<number>(keys.length).fill(0);
      for (const row of rows) {
        counts[row.pos] = parseInt(row.count, 10);
      }
      return counts;
    },
    loaderOptions,
    {
      tableName: options.tableName,
      identity: () => ({
        groupCol: options.groupCol,
        groupColType: options.groupColType,
        clause: options.clause?.instanceKey(),
      }),
    },
  );
}

// for now this only works for single column counts
// e.g. foreign key count
export class RawCountLoader<K extends any> implements Loader<K, number> {
  private loader: DataLoader<K, number> | undefined;
  // tableName, columns
  constructor(
    private options: QueryCountOptions,
    public context?: Context,
  ) {
    if (context && options.groupCol) {
      this.loader = createCountDataLoader(options, context);
    }
  }

  async load(id: K): Promise<number> {
    if (this.loader) {
      return this.loader.load(id);
    }

    const rows = await simpleCase(this.options, id, this.context);
    return rows[0];
  }

  clearAll() {
    this.loader && this.loader.clearAll();
  }
}

export class RawCountLoaderFactory implements LoaderFactory<ID, number> {
  name: string;
  private options: QueryCountOptions;
  constructor(options: SelectBaseDataOptions, col: string);
  constructor(options: QueryCountOptions);
  constructor(
    options: SelectBaseDataOptions | QueryCountOptions,
    col?: string,
  ) {
    if (typeof col === "string") {
      // old API
      this.options = {
        ...options,
        groupCol: col,
      };
    } else {
      this.options = options;
    }
    if (!this.options.groupCol && !this.options.clause) {
      throw new Error(
        `must pass at least one of groupCol and clause to RawCountLoaderFactory`,
      );
    }
    this.name =
      "rawCountLoader:" +
      JSON.stringify([
        this.options.tableName,
        this.options.groupCol,
        this.options.groupColType,
        this.options.clause?.instanceKey(),
      ]);
  }

  createLoader(context?: Context) {
    return getLoader(
      this,
      () => new RawCountLoader(this.options, context),
      context,
    );
  }
}
