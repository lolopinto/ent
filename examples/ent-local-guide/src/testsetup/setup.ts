import { DB, loadConfig } from "@snowtop/ent";
import config from "../ent.config";

loadConfig(config);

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
      port: Number(process.env.POSTGRES_PORT || 54329),
      sslmode: "disable",
    },
  });
});

afterAll(async () => {
  try {
    await DB.getInstance().endPool();
  } catch (err) {
    // ignore cases where the DB was never initialized in a focused unit test
  }
});
