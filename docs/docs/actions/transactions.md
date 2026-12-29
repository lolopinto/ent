---
sidebar_position: 16
---

# Transactions

Use `Transaction` to commit several actions' writes together. Actions prepare privacy checks, triggers and validators before the executor opens its write transaction. On PostgreSQL and SQLite, use `withTransactionScope` when the reads that drive those decisions also need to share the transaction.

## Transaction scopes

Open the scope **before the first read**. Load each input and construct each action inside the callback. Ent uses one reserved connection for reads, preparation, trigger changesets and writes. Observers run after a successful commit and connection release.

```ts
import { withTransactionScope } from "@snowtop/ent/action";

await withTransactionScope(
  async () => {
    const account = await Account.loadX(viewer, accountID);
    if (account.balance < amount) {
      throw new Error("Insufficient balance");
    }
    await EditAccountAction.create(viewer, account, {
      balance: account.balance - amount,
    }).saveX();
  },
  { maxRetries: 2 },
);
```

The same code runs on PostgreSQL and SQLite. The default isolation level is `"serializable"` with zero retries. A positive `maxRetries` lets Ent retry the **entire callback** on a known conflict. The scope exposes a zero-based `attempt`. A conflict while opening the transaction can consume an attempt before your callback runs.

| Behavior | PostgreSQL | SQLite |
| --- | --- | --- |
| Default writer | `BEGIN ISOLATION LEVEL SERIALIZABLE` | `BEGIN IMMEDIATE` reserves the writer before the first read |
| Standalone snapshot | `REPEATABLE READ READ ONLY` | `BEGIN` with `PRAGMA query_only = ON` |
| Retryable conflicts | Serialization failure (`40001`) or deadlock (`40P01`) | `SQLITE_BUSY` and its extended codes |
| SQL parameters | `$1`, `$2`, … | `?`, `?`, … |

Construct a new action with a freshly loaded Ent on every attempt. Generated edit actions preserve relative inputs such as `{ balance: { subtract: 30 } }` and recalculate the balance from that attempt's row. Run `tsent codegen --write-all` with the updated generator to refresh existing actions. Until then, create a new input object inside the callback on each attempt.

Keep external effects such as sending emails out of the callback and its triggers. Commit errors with an unknown outcome and observer errors do not trigger replay.

On SQLite, Ent reserves its single connection across every `await`, including for in-memory databases. Other asynchronous Ent reads and saves on that connection wait for release. Direct synchronous access fails while the connection is reserved. Keep scopes short and avoid waiting for another request that needs the same connection. Ent temporarily disables SQLite's blocking busy timeout and waits asynchronously between retries. It restores the connection settings on release.

Only PostgreSQL accepts `isolationLevel: "read committed"`. With this option, every cooperating writer must take the same locks before reading the state used for a decision. For example, lock an account with `await tx.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [accountID])` and then load it with Ent. A row lock only protects rows it actually locks. Prefer serializable isolation for decisions based on missing rows.

### Composing commands

Use `join: true` for a helper that can run independently or inside another command. It opens its own transaction when called alone. When it joins, the caller owns the single commit and retry budget. A joined helper receives the same scope and attempt number, including on retry.

```ts
import { withTransactionScope } from "@snowtop/ent/action";

function removeAdmin(teamID: string, memberID: string) {
  return withTransactionScope(
    () => RemoveAdminAction.saveXFromID(viewer, teamID, { memberID }),
    { join: true, maxRetries: 2 },
  );
}

await withTransactionScope(async () => {
  await addAdmin(teamID, replacementID);
  await removeAdmin(teamID, departingID);
});
```

Here the outer command uses the default of zero retries. Calling `removeAdmin` independently allows two retries. Nested writes require explicit joining and the same isolation level as the owner. A rejected joined callback fails the writer even if its caller catches the error. There are no savepoints or independent inner commits. A generated helper like `saveXFromID` can fail during its initial load, before Ent starts the save. Let that error escape the transaction callback, or wrap the whole helper in a joined callback as above if the caller needs to catch it.

When replacing a shared application lock, migrate every writer of the protected data together, including background jobs and scripts. Keep operation IDs and submitted review inputs stable. On every attempt, recheck permissions, receipts and expected revisions against fresh data. A changed decision may require a new review. Return responses only after the transaction resolves.

### Reading a consistent snapshot

`withReadSnapshot` opens a read-only transaction on either database. The scope reports `isolationLevel: "repeatable read"`. Here both views of the account see the same snapshot even if another request commits an update between them.

```ts
import { withReadSnapshot } from "@snowtop/ent/action";

const page = await withReadSnapshot(async () => {
  const account = await Account.loadX(viewer, accountID);
  const entries = await account.queryEntries().queryEnts();
  return { account, entries };
});
```

Ent rejects action preparation and execution inside a standalone snapshot. Both databases enforce read-only SQL. Custom reads preserve existing loaders and application read caches. A snapshot can handle an expected lookup error from a nested read helper. SQL failures still abort the transaction.

Nested reads share an existing snapshot or a serializable writer. In a writer, the helper sees provisional writes and inherits the writer's permissions, failure handling and cache invalidation. Check `tx.readOnly` for the owner's mode. A read-committed transaction cannot provide a stable snapshot across statements, so joining one with `withReadSnapshot` rejects.

### Application state and commit callbacks

Use the callback argument or `getTransactionScope()` from `@snowtop/ent/action` to access the active scope. Outside a transaction the getter returns `undefined`.

| Method | Lifetime |
| --- | --- |
| `tx.local(key, create)` | One value per key across the entire attempt, including joined helpers. |
| `tx.readLocal(key, create)` | One value per key until the next action graph completes or raw SQL runs in a writer. Stable throughout a read-only snapshot. |
| `tx.afterCommit(key, callback)` | The last callback for each key runs after successful commit and connection release, before action observers. |

```ts
const eventIDs = Symbol("event IDs");

await withTransactionScope(async (tx) => {
  const ids = tx.local(eventIDs, () => new Set<string>());
  const roles = tx.readLocal(viewer, () => new Map<string, string>());
  const event = await recordApprovedChange(viewer, roles);
  ids.add(event.id);
  tx.afterCommit("events", () => invalidateEvents([...ids]));
});
```

Use distinct keys for independent data. Include viewer identity in keys for permission-dependent reads. Reacquire read caches after a write. Clearing the cache cannot invalidate references your own code retains. Retries start with empty stores and discard all earlier callbacks. Ent awaits callbacks in order of first registration and logs failures without retrying committed work. Use a transactional outbox for durable delivery.

### Using actions inside a scope

- Await independent saves sequentially. A trigger can return child changesets as usual. Parallel root saves, multiple roots in `Transaction.run()`, and two edits or deletes of the same row in a single graph are rejected.
- Create a fresh action after calling `valid()`, `validX()`, or `validWithErrors()` in a scope. A standalone validation consumes its prepared graph.
- Treat returned Ents as snapshots. In a writer, recreate queries and loaders and reload mutation inputs after each save or direct SQL call on the transaction. An edit can return a row that no longer matches its default read filter, such as a newly archived record. Result privacy still applies, and ordinary loads still use the filter.
- In a PostgreSQL write scope, only rows from the final statement of a SQL batch can supply an Ent for an edit or delete. Earlier rows remain readable, even across several `SELECT` statements. If the last statement returns no rows, reload the Ent before editing it.
- Use `loadCustom`, `loadCustomData` and `loadCustomCount` for read-only queries. These preserve existing readers and can run during final validation. Use the transaction methods for writes and locks so Ent invalidates earlier reads.
- Use the supplied `tx.query`, `tx.queryAll` or `tx.exec` for raw SQL. `DB.getInstance().getPool()` inside the callback also uses the scope. Avoid previously captured pools, native handles and prepared statements. They cannot follow the scope. Leave transaction control and connection settings to Ent.
- Await every helper, query and save. A failed database query or save aborts the attempt even if the caller catches it.

### Requiring a scope and checking the final state

Add `requiresTransactionScope() { return true; }` to an action to require a caller-owned boundary. Return `"serializable" as const` to require that isolation level. This precondition also applies to builder saves and trigger children.

Two children can each pass an ordinary validator and together remove the last administrator. Add a final check to the action that owns the rule. Ent runs it once per executed action after all saves and before committing. PostgreSQL flushes deferred constraint triggers before the checks. SQLite can still reject the commit for a deferred foreign key violation. In either case a failed commit discards the callbacks and observers. Defining this method also requires a scope.

```ts
import DB, { Dialect } from "@snowtop/ent/core/db";
import type { ScopeValidationContext } from "@snowtop/ent/action";
import { EditMembershipActionBase } from "../../generated/membership/actions/edit_membership_action_base";

export default class EditMembershipAction extends EditMembershipActionBase {
  requiresTransactionScope() {
    return "serializable" as const;
  }

  async validateBeforeCommit(ctx: ScopeValidationContext) {
    const param = DB.getDialect() === Dialect.SQLite ? "?" : "$1";
    const result = await ctx.query(
      `SELECT 1 FROM members WHERE team_id = ${param} AND admin LIMIT 1`,
      [this.builder.existingEnt.teamId],
    );
    if (!result.rows.length) {
      throw new Error("A team must have an administrator");
    }
  }
}
```

Reload the data the rule needs. Ent reads run privacy again and bypass caches in this phase. Both application stores call their factories on every access. Joining helpers and registering commit callbacks are disabled during final validation. A thrown check rolls back the whole attempt and discards its observers. Skipped changesets and standalone validation do not schedule checks.

During `validateBeforeCommit`, both databases enforce read-only mode. SQL passed to `ctx.query`, `loadCustom`, `loadCustomData` or `loadCustomCount` must be a single read that can run as a subquery. Ent rejects any semicolon in the SQL text, even inside a quoted literal or at the end of a statement. Pass values containing semicolons as parameters. Use `await ctx.query("SELECT $1::text AS value", [";"])` on PostgreSQL or `await ctx.query("SELECT ? AS value", [";"])` on SQLite.

### Generated GraphQL mutations

At schema initialization, opt in by the actual mutation field name. This wraps the resolver, including generated ID lookups, before it constructs an action.

```ts
import { useTransactionScopes } from "@snowtop/ent/graphql";
import schema from "./generated/schema";

useTransactionScopes(schema, {
  accountEdit: { maxRetries: 2 },
  membershipDelete: {},
});
```

By default each selected field gets its own scope. GraphQL resolves payload fields after that scope commits. Throw to abort the resolver. Only enable retries when the entire resolver can be repeated safely.

For an atomic multi-field operation, put the entire GraphQL execution inside one `withTransactionScope` call. Leave those fields unwrapped or configure them with `join: true` and matching isolation. Inspect the execution result inside the callback and throw if `result.errors` contains any errors, including payload errors. Returning the result normally requests a commit. Rebuild per-request state for every retry.

## Grouping writes with Transaction

This example creates two contacts for the same user in a single transaction.

```ts
import { Viewer } from "@snowtop/ent";
import { Transaction } from "@snowtop/ent/action";

const viewer: Viewer = context.viewer;
const userId = viewer.viewerID!;
const action1 = CreateContactAction.create(viewer, {
  firstName: "Jon",
  lastName: "Snow",
  userId,
});
const action2 = CreateContactAction.create(viewer, {
  firstName: "Jon",
  lastName: "Snow",
  userId,
});

const tx = new Transaction(viewer, [action1, action2]);
await tx.run();
```

### Dependencies between actions

You can reference one action's builder in another action's input to express dependencies. The executor will resolve those dependencies inside the transaction.

```ts
import { Viewer } from "@snowtop/ent";
import { Transaction } from "@snowtop/ent/action";

const viewer: Viewer = context.viewer;
const userAction = CreateUserAction.create(viewer, {
  firstName: "Arya",
  lastName: "Stark",
  emailAddress: "arya@example.com",
  phoneNumber: "555-0101",
  password: "pa$$w0rd",
});

const contactAction = CreateContactAction.create(viewer, {
  firstName: "Needle",
  lastName: "Stark",
  userId: userAction.builder,
});

const tx = new Transaction(viewer, [userAction, contactAction]);
await tx.run();

const createdUser = await userAction.editedEntX();
const createdContact = await contactAction.editedEntX();
```

### Notes

- All actions should be created with the same viewer type, and you usually pass the same viewer instance to `Transaction`.
- If any action throws, nothing is committed.
- When passing builders as input values, make sure your privacy policy allows builders (for example, `AllowIfBuilder`).
