import { DB, IDViewer, loadConfig } from "@snowtop/ent";
import { Client } from "pg";
import config from "./ent.config";
import { SearchDocument } from "./ent/search_document";

test("generated unique lookup uses citext outside the branch search path", async () => {
  const dbConnectionString = process.env.DB_CONNECTION_STRING!;
  const setup = new Client({ connectionString: dbConnectionString });
  await setup.connect();
  try {
    await setup.query("CREATE SCHEMA feature");
    await setup.query(
      "CREATE TABLE feature.matrix_pg_search_documents (LIKE public.matrix_pg_search_documents INCLUDING ALL)",
    );
  } finally {
    await setup.end();
  }

  loadConfig({
    ...config,
    dbConnectionString,
    devSchema: { enabled: true, schemaName: "feature" },
  });
  const db = DB.getInstance();
  try {
    const id = "9140df1c-c92f-4559-9d71-6dd430f79a21";
    await db.getPool().query(
      `INSERT INTO matrix_pg_search_documents
        (id, document_handle, title, published_at, created_at, updated_at)
       VALUES ($1, 'Hello', 'Title', now(), now(), now())`,
      [id],
    );
    expect(await SearchDocument.loadIdFromHandle("HELLO")).toBe(id);
    const document = await SearchDocument.loadFromHandle(new IDViewer(id), "hello");
    expect(document?.id).toBe(id);
  } finally {
    await db.endPool();
  }
});
