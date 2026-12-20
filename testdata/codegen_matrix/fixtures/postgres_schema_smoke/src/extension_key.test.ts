import { DB, IDViewer, loadConfig } from "@snowtop/ent";
import { Client } from "pg";
import config from "./ent.config";
import { SearchDocument } from "./ent/search_document";
import CreateSearchDocumentAction from "./ent/search_document/actions/create_search_document_action";

const id = "9140df1c-c92f-4559-9d71-6dd430f79a21";
const viewer = new IDViewer(id);

beforeAll(async () => {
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
  await DB.getInstance()
    .getPool()
    .query(
      `INSERT INTO matrix_pg_search_documents
      (id, document_handle, document_slug, document_alias, title, published_at, created_at, updated_at)
     VALUES ($1, 'Hello', 'Intro', 'Welcome', 'Title', now(), now(), now())`,
      [id],
    );
});

afterAll(async () => {
  await DB.getInstance().endPool();
});

test("generated unique lookup uses citext outside the branch search path", async () => {
  expect(await SearchDocument.loadIdFromHandle("HELLO")).toBe(id);
  const document = await SearchDocument.loadFromHandle(viewer, "hello");
  expect(document?.id).toBe(id);
});

test.each([
  { column: "document_slug", slug: "INTRO", alias: "different" },
  { column: "document_alias", slug: "different", alias: "WELCOME" },
])(
  "generated action reloads a composite conflict on $column",
  async ({ column, slug, alias }) => {
    const action = CreateSearchDocumentAction.create(viewer, {
      handle: "another",
      category: "general",
      slug,
      alias,
      title: "New title",
      publishedAt: new Date(),
    });
    action.builder.orchestrator.setOnConflictOptions({
      onConflictCols: ["category", column],
    });
    expect((await action.saveX()).id).toBe(id);
  },
);
