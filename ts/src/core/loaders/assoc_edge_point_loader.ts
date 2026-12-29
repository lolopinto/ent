import { Data, ID, Loader, LoadRowOptions } from "../base";
import * as clause from "../clause";
import DB, { Dialect } from "../db";
import { log } from "../logger";
import { buildQueryData } from "../query_impl";
import { getLoaderMaxBatchSize, InstrumentedDataLoader } from "./loader";

interface Point {
  id1: ID;
  id2?: ID;
  query: LoadRowOptions;
}

type Result = Data | null | undefined;

function pointKey(id1: ID, id2?: ID) {
  return JSON.stringify([String(id1), id2 === undefined ? null : String(id2)]);
}

// PostgreSQL accepts uppercase, compact and braced UUIDs but returns lowercase
// 8-4-4-4-12 strings. Retry a missed key in that form so a matching edge isn't
// cached as absent. SQLite TEXT IDs must retain their exact spelling.
function postgresUUID(id: ID) {
  if (typeof id !== "string" || id.length < 32) {
    return id;
  }
  if (
    id.length === 36 &&
    id[8] === "-" &&
    id[13] === "-" &&
    id[18] === "-" &&
    id[23] === "-" &&
    id === id.toLowerCase()
  ) {
    return id;
  }
  const hex = id.replace(/[{}-]/g, "").toLowerCase();
  const parts =
    /^([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/.exec(
      hex,
    );
  return parts ? parts.slice(1).join("-") : id;
}

function pointClause(points: readonly Point[]) {
  // One viewer checking many destinations needs only one source binding.
  const first = points[0];
  if (first.id2 !== undefined && points.every((p) => p.id1 === first.id1)) {
    return clause.And(
      clause.Eq("id1", first.id1),
      new clause.inClause("id2", points.map((p) => p.id2), null),
    );
  }

  // Group by destination so queryAllID2 uses one IN list. Independent IN lists
  // on both columns would also fetch pairs the caller never requested.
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
      if (points.length === 1) {
        return [await readOne(points[0].query)];
      }

      const unique = points[0].id2 === undefined;
      const dialect = DB.getDialect();
      const indexed =
        dialect === Dialect.SQLite &&
        points.some(
          ({ id1, id2 }) => typeof id1 === "number" || typeof id2 === "number",
        );
      const matches = new Map<string | number, Result>();
      const batch = indexed
        ? sqlitePointQuery(base, points)
        : buildQueryData({
            ...base,
            clause: clause.And(pointClause(points), base.clause),
          });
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
        if (matches.has(key)) {
          return matches.get(key);
        }
        if (dialect === Dialect.Postgres && matches.size) {
          const src = postgresUUID(id1);
          const dst = id2 === undefined ? undefined : postgresUUID(id2);
          if (src !== id1 || dst !== id2) {
            const canonical = pointKey(src, dst);
            return matches.has(canonical) ? matches.get(canonical) : null;
          }
        }
        return null;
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
