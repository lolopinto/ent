// Run in a separate process so each driver initializes its own pool.
const assert = require("node:assert/strict");
const { PostgresTestDatabase } = require("./db/postgres_test_database");
const DB = require("../core/db").default;
const { readVersion } = require("../core/transaction_context");
const {
  getTransactionScope,
  withReadSnapshot,
  withTransactionScope,
} = require("../core/transaction");

async function main() {
  const test = new PostgresTestDatabase();
  await test.create();
  try {
    delete process.env.DB_CONNECTION_STRING;
    const driver = process.argv[2];
    const runtime = process.versions.bun ? "bun" : "node";
    DB.initDB({
      db: { ...test.connection, database: test.name },
      runtime,
      postgresDriver: driver,
    });
    const db = DB.getInstance();
    test.trackRuntimeDB(db);
    const pool = db.getPool();
    await pool.query(
      "CREATE TABLE balances (id integer PRIMARY KEY, amount integer)",
    );
    await pool.query("INSERT INTO balances VALUES (1,100)");
    // pg returns one QueryResult per statement. Bun SQL nests the sets in rows.
    const read = "SELECT * FROM balances";
    const sets = (batch) =>
      Array.isArray(batch) ? batch.map((r) => r.rows) : batch.rows;
    await withTransactionScope(async (tx) => {
      const [first, last] = sets(await tx.query(read + "; " + read));
      assert.equal(readVersion().fresh.has(first[0]), false);
      assert.equal(readVersion().fresh.has(last[0]), true);

      const [before, empty] = sets(
        await tx.queryAll(read + "; UPDATE balances SET amount = amount"),
      );
      assert.equal(empty.length, 0);
      assert.equal(readVersion().fresh.has(before[0]), false);
    });
    await withReadSnapshot(async (tx) => {
      const [first, last] = sets(await tx.query(read + "; " + read));
      assert.equal(readVersion().fresh.has(first[0]), true);
      assert.equal(readVersion().fresh.has(last[0]), true);
    });
    const balance = async () =>
      (await db.getPool().query("SELECT amount FROM balances")).rows[0].amount;
    const attempts = [];
    let meet;
    const both = new Promise((resolve) => {
      meet = resolve;
    });
    const debit = (amount) =>
      withTransactionScope(
        async (tx) => {
          attempts.push(tx.attempt);
          assert.equal(tx, getTransactionScope());
          assert.equal(tx, db.getPool());
          const initial = await balance();
          if (!tx.attempt) {
            if (attempts.length === 2) {
              meet();
            }
            await both;
          }
          await tx.exec("UPDATE balances SET amount = $1", [initial - amount]);
          assert.equal(await balance(), initial - amount);
        },
        { maxRetries: 2 },
      );
    await Promise.all([debit(20), debit(30)]);
    assert.equal(await balance(), 50);
    assert.ok(attempts.includes(1));
    await withReadSnapshot(async (tx) => {
      assert.equal(tx.readOnly, true);
      assert.equal(await balance(), 50);
      // This pool was captured before BEGIN and uses a separate connection.
      await pool.query("UPDATE balances SET amount = 60");
      assert.equal(await withReadSnapshot(balance), 50);
    });
    assert.equal(await balance(), 60);
    await assert.rejects(
      withReadSnapshot(async (tx) => {
        await tx.query("UPDATE balances SET amount = 0");
      }),
      /read.only/i,
    );
    await withTransactionScope(async (tx) => {
      await tx.exec("UPDATE balances SET amount = 50");
      assert.equal(await withReadSnapshot(balance), 50);
    });
    let captured;
    await assert.rejects(
      withTransactionScope(async (tx) => {
        captured = tx;
        await tx.exec("UPDATE balances SET amount = 0");
        throw new Error("abort");
      }),
      /abort/,
    );
    assert.equal(await balance(), 50);
    assert.throws(() => captured.query("SELECT 1"), /outside/);
    assert.equal(getTransactionScope(), undefined);
    console.log(`transaction runtime passed: ${runtime}/${driver}`);
  } finally {
    await test.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
