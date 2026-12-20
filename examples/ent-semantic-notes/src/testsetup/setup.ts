import "src/global_augment";
import { DB, loadConfig } from "@snowtop/ent";
import globalSchema from "src/schema/__global__schema";

beforeAll(() => {
  const db = process.env.POSTGRES_TEST_DB;
  if (!db) {
    return;
  }

  loadConfig({
    db: {
      database: db,
      host: "localhost",
      user: process.env.POSTGRES_USER || "postgres",
      password: process.env.POSTGRES_PASSWORD || "postgres",
      port: Number(process.env.POSTGRES_PORT || 54330),
      sslmode: "disable",
    },
    extensions: globalSchema.dbExtensions,
    devSchema: process.env.POSTGRES_TEST_SCHEMA
      ? {
          enabled: true,
          schemaName: process.env.POSTGRES_TEST_SCHEMA,
          includePublic: process.env.POSTGRES_TEST_INCLUDE_PUBLIC === "true",
        }
      : undefined,
  });
});

afterAll(async () => {
  try {
    await DB.getInstance().endPool();
  } catch (err) {
    // ignore focused unit tests where the DB never initialized
  }
});
