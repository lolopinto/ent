// The harness must resolve the package installed in this generated app.
const assert = require("node:assert/strict");
const { realpathSync } = require("node:fs");
const { createGraphQLFetchHandler } = require("@snowtop/ent/graphql");
const {
  DB,
  IDViewer,
  LoggedOutViewer,
  getSQLState,
  loadConfig,
} = require("@snowtop/ent");
const {
  Transaction,
  getTransactionScope,
  withReadSnapshot,
  withTransactionScope,
} = require("@snowtop/ent/action");

async function run() {
  assert.equal(
    realpathSync(require.resolve("@snowtop/ent")),
    realpathSync(process.env.ENT_MATRIX_ENTRY),
  );
  loadConfig(require("./src/ent.config").default);
  loadConfig();
  const db = DB.getInstance();
  assert.equal(db.db.runtime, typeof Bun === "undefined" ? "node" : "bun");
  assert.equal(db.db.postgresDriver, process.env.ENT_POSTGRES_DRIVER);
  const { Account, SearchDocument } = require("./src/ent");
  const Create =
    require("./src/ent/search_document/actions/create_search_document_action").default;
  const schema = require("./src/graphql/generated/schema").default;
  const viewer = new IDViewer("11111111-1111-4111-8111-111111111111");

  const CreateUser = require("./src/ent/user/actions/create_user_action").default;
  const CreateAccount =
    require("./src/ent/account/actions/create_account_action").default;
  const EditAccount =
    require("./src/ent/account/actions/edit_account_action").default;
  const owner = await CreateUser.create(viewer, {
    emailAddress: "debit@example.com",
  }).saveX();
  const account = await CreateAccount.create(viewer, {
    ownerId: owner.id,
    accountNumber: "retry",
    balance: 100,
  }).saveX();
  // The retained account must never cache the aborted edit's deferred value.
  await assert.rejects(
    withTransactionScope(async () => {
      const saved = await EditAccount.saveXFromID(viewer, account.id, { memo: "provisional" });
      assert.equal(await saved.memo(), "provisional");
      await account.memo();
    }),
    /reload/,
  );
  assert.equal(await account.memo(), null);

  // Replay the same relative input and reload deferred fields after a competing debit.
  const input = { balance: { subtract: 30 } };
  const outside = db.getPool();
  const attempts = [];
  await withTransactionScope(
    async (tx) => {
      attempts.push(tx.attempt);
      const fresh = await Account.loadX(viewer, account.id);
      assert.equal(await fresh.memo(), tx.attempt ? "competing debit" : null);
      const debit = EditAccount.create(viewer, fresh, input);
      if (!tx.attempt) {
        await outside.query(
          "UPDATE matrix_core_accounts SET balance = balance - 20, memo = 'competing debit' WHERE id = $1",
          [account.id],
        );
      }
      await debit.saveX();
    },
    { maxRetries: 1 },
  );
  assert.deepEqual(attempts, [0, 1]);
  assert.equal((await Account.loadX(viewer, account.id)).balance, 50);
  assert.deepEqual(input, { balance: { subtract: 30 } });

  // Create privacy runs before a trigger can fill required columns.
  const CreateReminder =
    require("./src/ent/reminder/actions/create_reminder_action").default;
  for (const [input, expected] of [
    [{ title: "supplied date", scheduled: "2026-02-11" }, "2026-02-11"],
    [{ title: "trigger date" }, "2026-02-12"],
    [{ title: "explicit null", scheduled: null }, "2026-02-12"],
  ]) {
    const action = CreateReminder.create(viewer, input);
    const partial =
      await action.builder.orchestrator.getPossibleUnsafeEntForPrivacy();
    assert.equal(partial.scheduled, input.scheduled);
    assert.equal(partial.labels, undefined);
    const reminder = await action.saveX();
    assert.equal(reminder.scheduled, expected);
    assert.deepEqual(reminder.labels, ["trigger"]);
  }

  const keys = (title) => ({ handle: title, slug: title, alias: title });
  const fields = {
    publishedAt: new Date("2026-01-01T00:00:00Z"),
    publishedOn: "2026-01-01",
    ranks: [2, 5],
    prefs: { theme: "dark" },
  };
  // Privacy builds a partial entity first. Defaults arrive from RETURNING.
  const defaulted = await Create.create(viewer, {
    ...keys("defaults"),
    title: "defaults",
    publishedAt: fields.publishedAt,
  }).saveX();
  assert.equal(defaulted.publishedOn, "2024-01-02");
  assert.deepEqual(defaulted.ranks, []);
  assert.deepEqual(defaulted.prefs, { theme: "light" });
  assert.equal(defaulted.category, "general");

  const tags = ["ONE", null, "TWO"];
  const tagged = Create.create(viewer, {
    ...fields,
    ...keys("tagged"),
    title: "tagged",
    tags,
  });
  const preview = await tagged.builder.orchestrator.getPossibleUnsafeEntForPrivacy();
  const saved = await tagged.saveX();
  const reloaded = await SearchDocument.loadX(viewer, saved.id);
  const raw = await db.getPool().query(
    "SELECT to_json(tags) AS tags FROM matrix_pg_search_documents WHERE id = $1",
    [saved.id],
  );
  assert.deepEqual(raw.rows[0].tags, tags);
  assert.deepEqual(preview.tags, tags);
  assert.deepEqual(saved.tags, tags);
  assert.deepEqual(reloaded.tags, tags);

  // Reusing a defaulted struct must preserve omissions and explicit nulls.
  for (const [title, prefs] of [
    ["copy", defaulted.prefs],
    ["nullable", { theme: "dark", detail: null, history: null }],
  ]) {
    const copy = await Create.create(viewer, {
      ...fields,
      ...keys(title),
      title,
      prefs,
    }).saveX();
    assert.deepEqual(copy.prefs, prefs);
  }

  const lookup = { externalId: "doc-1" };
  const keyed = await Create.create(viewer, {
    ...fields,
    ...keys("keyed"),
    title: "keyed",
    lookup,
  }).saveX();
  assert.equal(
    (await SearchDocument.loadFromLookup(viewer, lookup)).id,
    keyed.id,
  );
  assert.equal(
    (await SearchDocument.loadFromLookupX(viewer, lookup)).id,
    keyed.id,
  );
  assert.equal(await SearchDocument.loadIdFromLookup(lookup), keyed.id);
  assert.equal(
    (await SearchDocument.loadRawDataFromLookup(lookup)).id,
    keyed.id,
  );
  assert.equal(
    await SearchDocument.loadFromLookup(new LoggedOutViewer(), lookup),
    null,
  );

  // Older revisions omit the optional author.
  await db.getPool().query(
    `UPDATE matrix_pg_search_documents SET
       review_dates = ARRAY[DATE '2026-02-13', NULL, DATE '2026-02-15'],
       prefs =
       '{"theme":"light","history":[{"title":"original"}]}'::jsonb WHERE id = $1`,
    [defaulted.id],
  );
  const older = await SearchDocument.loadX(viewer, defaulted.id);
  assert.deepEqual(older.reviewDates, ["2026-02-13", null, "2026-02-15"]);
  assert.deepEqual(older.prefs, {
    theme: "light",
    history: [{ title: "original" }],
  });

  // Exercise the generated field resolvers on the same row we just hydrated.
  const {
    GraphQLSchema,
    GraphQLObjectType,
    graphql: execute,
  } = require("graphql");
  const readSchema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "ReadExisting",
      fields: {
        document: {
          type: schema.getType("SearchDocument"),
          resolve: () => older,
        },
      },
    }),
  });
  const read = await execute({
    schema: readSchema,
    source:
      "{ document { reviewDates prefs { history { title author { fullName } } } } }",
    contextValue: { getViewer: () => viewer },
  });
  assert.ifError(read.errors?.[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(read.data.document)), {
    reviewDates: ["2026-02-13", null, "2026-02-15"],
    prefs: { history: [{ title: "original", author: null }] },
  });

  await db.getPool().query(
    `UPDATE matrix_pg_search_documents SET
       prefs = '{"theme":"light","history":[{"title":"invalid","author":{}}]}'::jsonb
       WHERE id = $1`,
    [defaulted.id],
  );
  await assert.rejects(SearchDocument.loadX(viewer, defaulted.id), /full_name/);
  // The generated helper fails while loading its target, before saveX.
  // A joined command must still abort its owner if the caller handles it.
  const Edit =
    require("./src/ent/search_document/actions/edit_search_document_action").default;
  await assert.rejects(
    withTransactionScope(async () => {
      await assert.rejects(
        withTransactionScope(
          () => Edit.saveXFromID(viewer, defaulted.id, { title: "invalid" }),
          { join: true },
        ),
        /full_name/,
      );
    }),
    /full_name/,
  );

  const create = (title) => Create.create(viewer, { ...fields, ...keys(title), title });
  const first = await create("one").saveX();
  await assert.rejects(
    withTransactionScope(
      () => Edit.saveXFromID(viewer, first.id, { title: "weak isolation" }),
      { isolationLevel: "read committed" },
    ),
    /action requires a serializable transaction scope/,
  );
  const second = await create("two").saveX();
  assert.equal(
    await SearchDocument.load(new LoggedOutViewer(), first.id),
    null,
  );
  const docs = await withReadSnapshot(async () => {
    // Generated applications mix custom SQL and batched Ent reads.
    const [documents] = await Promise.all([
      SearchDocument.loadMany(viewer, second.id, first.id),
      SearchDocument.loadCustomData({ query: "SELECT 1", values: [] }),
    ]);
    return documents;
  });
  assert.equal(docs.size, 2);
  const loaded = docs.get(first.id);
  assert.equal(loaded.publishedOn, fields.publishedOn);
  assert.deepEqual(loaded.ranks, fields.ranks);
  assert.deepEqual(loaded.prefs, fields.prefs);

  // A uniqueness failure on the second write must undo the first.
  const tx = new Transaction(viewer, [
    create("duplicate"),
    create("duplicate"),
  ]);
  await assert.rejects(tx.run(), (err) => getSQLState(err) === "23505");
  const { rows } = await db
    .getPool()
    .query(
      "SELECT title FROM matrix_pg_search_documents WHERE title = 'duplicate'",
    );
  assert.deepEqual(rows, []);

  const handle = createGraphQLFetchHandler({
    schema,
    authenticate: () => viewer,
  });
  const response = await handle(
    new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: `mutation Create($input: SearchDocumentCreateInput!) {
      searchDocumentCreate(input: $input) {
        searchDocument { id title publishedOn ranks prefs { theme } }
      }
    }`,
        variables: {
          input: {
            ...fields,
            ...keys("three"),
            title: "three",
            publishedAt: fields.publishedAt.toISOString(),
          },
        },
      }),
    }),
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ifError(result.errors?.[0]);
  const { id, ...document } = result.data.searchDocumentCreate.searchDocument;
  assert.deepEqual(document, {
    title: "three",
    publishedOn: fields.publishedOn,
    ranks: fields.ranks,
    prefs: fields.prefs,
  });
  // The resolver must enter the scope before the generated ID load. The
  // action's final check sees the edit and can still roll the write back.
  const editDocument = (title) =>
    execute({
      schema,
      source: `mutation Edit($input: SearchDocumentEditInput!) {
        searchDocumentEdit(input: $input) { searchDocument { title } }
      }`,
      variableValues: { input: { id, title } },
      contextValue: { getViewer: () => viewer },
    });
  const rejected = await editDocument("reserved");
  assert.equal(rejected.errors?.[0].message, "reserved document title");
  assert.equal(getTransactionScope(), undefined);

  // A successful resolver inside an existing writer must leave commit to its owner.
  await assert.rejects(
    withTransactionScope(async () => {
      const edited = await editDocument("provisional");
      assert.ifError(edited.errors?.[0]);
      assert.equal(edited.data.searchDocumentEdit.searchDocument.title, "provisional");
      throw new Error("owner rollback");
    }),
    /owner rollback/,
  );
  assert.equal(
    (await db.getPool().query(
      "SELECT count(*)::int AS count FROM matrix_pg_search_documents WHERE title = 'three'",
    )).rows[0].count,
    1,
  );
  console.log(
    "Completed PostgreSQL consumer",
    db.db.runtime,
    db.db.postgresDriver,
  );
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (DB.instance) await DB.instance.endPool();
  });
