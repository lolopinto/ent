import { Data, ID, Loader, LoadRowOptions } from "../base";
import * as clause from "../clause";
import DB, { Dialect } from "../db";
import { log } from "../logger";
import { buildQueryData } from "../query_impl";
import { getLoaderMaxBatchSize, InstrumentedDataLoader } from "./loader";

interface Point {
  id1: ID;
  id2?: ID;
}

type Result = Data | null | undefined;

function pointID(id: ID) {
  // Generated edge tables use UUIDs on Postgres and case-sensitive text
  // on SQLite. Postgres returns a canonical UUID even for other spellings.
  const value = String(id);
  if (DB.getDialect() === Dialect.Postgres && value.length >= 32) {
    const hex = value.replace(/[{}-]/g, "");
    if (/^[a-f0-9]{32}$/i.test(hex)) {
      return hex.toLowerCase();
    }
  }
  return value;
}

function pointKey(id1: ID, id2?: ID) {
  return JSON.stringify([
    pointID(id1),
    id2 === undefined ? null : pointID(id2),
  ]);
}

// Group by destination so queryAllID2 uses one IN list. Independent IN lists
// on both columns would also fetch pairs the caller never requested.
function pointClause(points: readonly Point[]) {
  const sources = new Map<ID | undefined, ID[]>();
  for (const { id1, id2 } of points) {
    const ids = sources.get(id2);
    if (ids) {
      ids.push(id1);
    } else {
      sources.set(id2, [id1]);
    }
  }
  return clause.OrOptional(
    ...Array.from(sources, ([id2, ids]) => {
      const bySource = new clause.inClause("id1", ids, null);
      return id2 === undefined
        ? bySource
        : clause.And(bySource, clause.Eq("id2", id2));
    }),
  );
}

// SQLite applies the TEXT affinity of the edge columns to numeric bindings.
// Join the original parameters with their positions so that SQLite itself
// matches e.g. a bound 1 against "1.0", including mixed text/number batches.
function sqlitePointQuery(base: LoadRowOptions, points: readonly Point[]) {
  const unique = points[0].id2 === undefined;
  const values: ID[] = [];
  const tuples = points.map(({ id1, id2 }, index) => {
    values.push(id1);
    if (id2 !== undefined) {
      values.push(id2);
    }
    return unique ? `(${index}, ?)` : `(${index}, ?, ?)`;
  });
  const columns = unique
    ? "__ent_pos, __ent_src"
    : "__ent_pos, __ent_src, __ent_dst";
  const match = unique
    ? "id1 = p.__ent_src"
    : "id1 = p.__ent_src AND id2 = p.__ent_dst";
  const select = buildQueryData({
    ...base,
    fields: [...base.fields, "p.__ent_pos"],
    join: [
      {
        tableName: "__ent_points",
        alias: "p",
        clause: clause.Expression(match),
      },
    ],
  });
  return {
    query: `WITH __ent_points(${columns}) AS (VALUES ${tuples.join(", ")}) ${select.query}`,
    values: [...values, ...select.values],
    logValues: [...values, ...select.logValues],
  };
}

export function createEdgePointLoader(
  base: LoadRowOptions,
  identity: string,
  readOne: (options: LoadRowOptions) => Promise<Result>,
  readMany: (sql: string, values: any[], logValues: any[]) => Promise<Data[]>,
): Loader<Point, Result> {
  const loader = new InstrumentedDataLoader<Point, Result>(
    "assocEdgePointLoader",
    async (points) => {
      const query = () => ({
        ...base,
        clause: clause.And(pointClause(points), base.clause),
      });
      if (points.length === 1) {
        return [await readOne(query())];
      }

      const unique = points[0].id2 === undefined;
      const indexed =
        DB.getDialect() === Dialect.SQLite &&
        points.some(
          ({ id1, id2 }) => typeof id1 === "number" || typeof id2 === "number",
        );
      const matches = new Map<string | number, Result>();
      const batch = indexed
        ? sqlitePointQuery(base, points)
        : buildQueryData(query());
      const rows = await readMany(batch.query, batch.values, batch.logValues);
      for (const row of rows) {
        const key = indexed
          ? row.__ent_pos
          : pointKey(row.id1, unique ? undefined : row.id2);
        if (indexed) {
          delete row.__ent_pos;
        }
        if (matches.has(key)) {
          // Match loadRow's handling of a violated uniqueness constraint.
          log("error", "got more than one row for edge in " + base.tableName);
          matches.set(key, undefined);
        } else {
          matches.set(key, row);
        }
      }
      return points.map(({ id1, id2 }, index) => {
        const key = indexed ? index : pointKey(id1, id2);
        return matches.has(key) ? matches.get(key) : null;
      });
    },
    {
      // ContextCache owns each point's promise and result, including misses.
      // Do not create a second result cache or prime it after a write.
      cache: false,
      // Leave room for the shared predicates under SQLite's expression and
      // parameter limits, even if every pair has a different destination.
      maxBatchSize:
        DB.getDialect() === Dialect.SQLite
          ? Math.min(getLoaderMaxBatchSize(), 400)
          : getLoaderMaxBatchSize(),
    },
    { tableName: base.tableName, identity: () => identity },
  );
  return {
    load: (point) => loader.load(point),
    clearAll: () => loader.clearAll(),
  };
}
