import DataLoader from "dataloader";
import {
  ID,
  Context,
  Loader,
  LoaderFactory,
  SelectBaseDataOptions,
} from "../base";
import { loadRow, loadRows, performRawQuery } from "../ent";
import { buildQueryData, type BuiltQueryData } from "../query_impl";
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
  options: QueryCountOptions & { isAssocEdge?: boolean },
  context?: Context,
) {
  const loaderName = options.groupCol
    ? `rawCountLoader:${options.tableName}:${options.groupCol}`
    : options.clause
      ? `rawCountLoader:${options.tableName}:clause`
      : `rawCountLoader:${options.tableName}`;
  let maxBatchSize = getLoaderMaxBatchSize();
  let positionalLimit = maxBatchSize;
  if (DB.getDialect() === Dialect.SQLite) {
    // Budget for SQLite builds with a 999-variable limit. Count shared
    // predicates once. Positional queries bind each key in both IN and VALUES,
    // so 400 keys leave 199 bindings for filters. Reduce that cap for larger filters.
    const available = 999 - (options.clause?.values().length ?? 0);
    positionalLimit = Math.max(1, Math.min(400, Math.floor(available / 2)));
    const limit = options.isAssocEdge ? Math.max(1, available) : positionalLimit;
    maxBatchSize = Math.min(maxBatchSize, limit);
  }
  const loaderOptions: DataLoader.Options<K, number> = {
    maxBatchSize,
    cacheMap: createLoaderCacheMap(options),
  };

  return new InstrumentedDataLoader(
    loaderName,
    async function loadBatch(keys: K[]): Promise<number[]> {
      if (!keys.length) {
        return [];
      }

      // keep query simple if we're only fetching for one id
      if (keys.length == 1 || !options.groupCol) {
        return simpleCase(options, keys[0], context);
      }

      // Generated id1 columns round-trip canonical UUIDs unchanged on both
      // databases. A custom column can compare UUID-shaped text differently.
      const byID = options.isAssocEdge && keys.every(isCanonicalUUID);
      // Only association batches can switch to positional matching at dispatch.
      if (!byID && keys.length > positionalLimit) {
        const counts: number[] = [];
        for (let i = 0; i < keys.length; i += positionalLimit) {
          counts.push(...(await loadBatch(keys.slice(i, i + positionalLimit))));
        }
        return counts;
      }

      let cls: clause.Clause = new clause.inClause(
        options.groupCol,
        keys,
        byID ? "uuid" : (options.groupColType ?? null),
      );
      if (options.clause) {
        cls = clause.And(cls, options.clause);
      }

      const grouped = {
        tableName: options.tableName,
        groupby: options.groupCol,
        clause: cls,
      };
      if (byID) {
        const rows = await loadRows({
          ...grouped,
          fields: ["count(1) as count", options.groupCol],
        });
        const counts = new Map<K, number>();
        for (const row of rows) {
          counts.set(row[options.groupCol], parseInt(row.count, 10));
        }
        return keys.map((key) => counts.get(key) ?? 0);
      }

      return countsByPosition(
        buildQueryData({
          ...grouped,
          fields: ["count(1) as count", `${options.groupCol} as group_key`],
        }),
        keys.length,
      );
    },
    loaderOptions,
    {
      tableName: options.tableName,
      identity: () => ({
        groupCol: options.groupCol,
        groupColType: options.groupColType,
        isAssocEdge: options.isAssocEdge,
        clause: options.clause?.instanceKey(),
      }),
    },
  );
}

function isCanonicalUUID(key: unknown) {
  return (
    typeof key === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key)
  );
}

async function countsByPosition(grouped: BuiltQueryData, size: number) {
  // The first `size` parameters belong to IN. PostgreSQL infers their type
  // from the group column and reuses them in VALUES. SQLite needs a second
  // binding for each key, so bind() repeats only those parameters.
  const postgres = DB.getDialect() === Dialect.Postgres;
  const inputs = Array.from(
    { length: size },
    (_, i) => `(${i}, ${postgres ? "$" + (i + 1) : "?"})`,
  );

  // Count each group before joining it to the original input positions.
  // This uses the database's equality rules without counting a row twice
  // when different keys match it. For example, on a case-insensitive column,
  // ["Admin", "admin", "missing"] with two admin rows produces (0, 2) and
  // (1, 2). The unmatched position keeps its initial zero, giving [2, 2, 0].
  const sql =
    `WITH __ent_counts AS (${grouped.query}), ` +
    `__ent_inputs(pos, input_key) AS (VALUES ${inputs.join(", ")}) ` +
    "SELECT pos, count FROM __ent_counts JOIN __ent_inputs ON group_key = input_key";
  const bind = (values: any[]) =>
    postgres ? values : values.concat(values.slice(0, size));
  const rows = await performRawQuery(
    sql,
    bind(grouped.values),
    bind(grouped.logValues),
  );
  const counts = new Array<number>(size).fill(0);
  for (const row of rows) {
    counts[row.pos] = parseInt(row.count, 10);
  }
  return counts;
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
