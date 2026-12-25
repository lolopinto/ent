import { buildQueryData, DB } from "@snowtop/ent";
import { Dialect } from "@snowtop/ent/core/db";
import { TempDB } from "@snowtop/ent/testutils/db/temp_db";
import {
  dWithin,
  geoPoint,
  GeographyPointType,
  GeometryPointType,
  selectDistance,
} from "./postgis";

const postgres =
  process.env.ENT_POSTGIS_TEST === "true" ? describe : describe.skip;

postgres("PostGIS outside the dev search path", () => {
  const port = Number(process.env.POSTGRES_PORT || 5432);
  const options = { dialect: Dialect.Postgres, postgresPort: port };
  const tdb = new TempDB(options);
  const previous = process.env.DB_CONNECTION_STRING;
  beforeAll(async () => {
    await tdb.beforeAll(false);
    await tdb.getPostgresClient().query(`
      CREATE SCHEMA extensions;
      CREATE EXTENSION postgis SCHEMA extensions;
      CREATE SCHEMA feature;
      CREATE TABLE feature.places (
        location extensions.geography(Point,4326),
        shape extensions.geometry(Point,4326)
      );
    `);
  });
  afterAll(async () => {
    if (previous !== undefined) {
      process.env.DB_CONNECTION_STRING = previous;
    }
    await tdb.afterAll();
  });

  test("decodes geography, geometry, arrays and distance results", async () => {
    DB.initDB({
      runtime: "Bun" in globalThis ? "bun" : "node",
      postgresDriver: process.env.ENT_POSTGRES_DRIVER === "bun" ? "bun" : "pg",
      db: {
        host: "localhost",
        port,
        database: tdb.getDB(),
        user: process.env.POSTGRES_USER,
        password: process.env.POSTGRES_PASSWORD,
      },
      devSchema: { enabled: true, schemaName: "feature", includePublic: false },
      extensions: [{ name: "postgis", installSchema: "extensions" }],
    });
    tdb.trackRuntimeDB();
    expect(DB.getInstance().db.postgresDriver).toBe(
      process.env.ENT_POSTGRES_DRIVER ?? "pg",
    );
    const pool = DB.getInstance().getPool();
    const point = geoPoint(-73, 40);
    const write = await pool.query(
      `INSERT INTO places VALUES ($1, $2) RETURNING location, shape,
       ARRAY[shape,NULL] AS shapes, ARRAY[location,NULL] AS locations`,
      [GeographyPointType().format(point), GeometryPointType().format(point)],
    );
    expect(write.rows).toEqual([
      {
        location: point,
        shape: point,
        shapes: [point, null],
        locations: [point, null],
      },
    ]);
    const { query, values } = buildQueryData({
      tableName: "places",
      fields: ["location", selectDistance("meters", "location", point)],
      clause: dWithin("location", point, 100),
    });
    expect((await pool.query(query, values)).rows).toEqual([
      { location: point, meters: 0 },
    ]);
  });
});
