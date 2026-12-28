import { Data, ID, Loader, LoadRowOptions } from "../base";
import * as clause from "../clause";
import DB, { Dialect } from "../db";
import { log } from "../logger";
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

export function createEdgePointLoader(
  base: LoadRowOptions,
  identity: string,
  readOne: (options: LoadRowOptions) => Promise<Result>,
  readMany: (options: LoadRowOptions) => Promise<Data[]>,
): Loader<Point, Result> {
  const loader = new InstrumentedDataLoader<Point, Result>(
    "assocEdgePointLoader",
    async (points) => {
      const query = {
        ...base,
        clause: clause.And(pointClause(points), base.clause),
      };
      if (points.length === 1) {
        return [await readOne(query)];
      }

      const unique = points[0].id2 === undefined;
      const matches = new Map<string, Result>();
      for (const row of await readMany(query)) {
        const key = pointKey(row.id1, unique ? undefined : row.id2);
        if (matches.has(key)) {
          // Match loadRow's handling of a violated uniqueness constraint.
          log("error", "got more than one row for edge in " + base.tableName);
          matches.set(key, undefined);
        } else {
          matches.set(key, row);
        }
      }
      return points.map(({ id1, id2 }) => {
        const key = pointKey(id1, id2);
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
