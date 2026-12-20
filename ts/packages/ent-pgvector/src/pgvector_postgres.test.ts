import { buildQueryData, DB } from "@snowtop/ent";
import { Expression } from "@snowtop/ent/core/clause";
import { Dialect } from "@snowtop/ent/core/db";
import { TempDB } from "@snowtop/ent/testutils/db/temp_db";
import { nearestNeighbor } from "./pgvector";

const postgres =
  process.env.ENT_PGVECTOR_TEST === "true" ? describe : describe.skip;

postgres("pgvector installed outside the dev search path", () => {
  const options = {
    dialect: Dialect.Postgres,
    postgresPort: Number(process.env.POSTGRES_PORT || 5432),
  };
  const tdb = new TempDB(options);
  const previous = process.env.DB_CONNECTION_STRING;

  beforeAll(async () => {
    await tdb.beforeAll(false);
    await tdb.getPostgresClient().query(`
      CREATE SCHEMA extensions;
      CREATE EXTENSION vector SCHEMA extensions;
      CREATE SCHEMA feature;
      CREATE TABLE feature.items(id int, embedding extensions.vector(2));
      INSERT INTO feature.items VALUES (1, '[0,0]'), (2, '[3,4]');
      CREATE TABLE extensions.only_in_extensions(id int);
    `);
  });

  afterAll(async () => {
    if (previous !== undefined) {
      process.env.DB_CONNECTION_STRING = previous;
    }
    await tdb.afterAll();
  });

  test.each([false, true])(
    "nearestNeighbor works with includePublic=%s",
    async (includePublic) => {
      DB.initDB({
        postgresDriver: "pg",
        db: {
          host: "localhost",
          port: options.postgresPort,
          database: tdb.getDB(),
          user: process.env.POSTGRES_USER,
          password: process.env.POSTGRES_PASSWORD,
        },
        devSchema: { enabled: true, schemaName: "feature", includePublic },
        extensions: [{ name: "vector", installSchema: "extensions" }],
      });
      tdb.trackRuntimeDB();
      const pool = DB.getInstance().getPool();
      const nearest = nearestNeighbor("embedding", [0, 0], { metric: "l2" });
      const { query, values } = buildQueryData({
        tableName: "items",
        clause: Expression("TRUE"),
        fields: ["id", nearest.field],
        orderby: [nearest.orderBy],
        limit: 1,
      });
      expect((await pool.query(query, values)).rows).toEqual([
        { id: 1, distance: 0 },
      ]);
      const result = await pool.query(
        "SELECT to_regclass('only_in_extensions') IS NULL AS isolated",
      );
      expect(result.rows).toEqual([{ isolated: true }]);
    },
  );
});
