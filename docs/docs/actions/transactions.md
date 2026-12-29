---
sidebar_position: 16
---

# Transactions

- Use [`Transaction`](#basic-usage) to commit several actions' writes together.
- Use [`withTransactionScope`](#transaction-scopes) when a read determines what to write, such as checking a balance before a debit.
- Use [`withReadSnapshot`](#reading-a-consistent-snapshot) when several reads need a consistent view of the data.

## Grouping writes with Transaction {#basic-usage}

`Transaction.run()` prepares the actions, including privacy checks, [triggers](/docs/actions/triggers) and validators, before opening the write transaction. If those reads need to share the transaction, [open a scope](#transaction-scopes) before creating the actions and call each action's `saveX()` in sequence.

Here both contacts are saved together. If either action throws, neither contact is saved.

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
  firstName: "Arya",
  lastName: "Stark",
  userId,
});

const tx = new Transaction(viewer, [action1, action2]);
await tx.run();
```

### Dependencies between actions

Pass one action's builder to another action to use an ID that doesn't exist yet. Ent creates the user first, then uses the new ID to create the contact.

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

- Use the same viewer type for all actions. Usually you can pass the same viewer instance to each one.
- When passing a builder as input, make sure the privacy policy allows it, for example with `AllowIfBuilder`.

## Transaction scopes

Open the scope **before the first read**. This keeps the balance check and the debit in the same transaction, on the same connection.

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

**Use a scope for every writer that makes this decision.** A background job that reads the balance before opening its transaction can still overwrite the debit with a stale value. If you're replacing a shared lock, keep it until all actions, jobs and scripts that change the balance have switched.

### Retrying a transaction

By default, Ent uses serializable isolation and makes one attempt. Here `maxRetries: 2` lets Ent retry the **entire callback** up to twice on a [database conflict](#database-differences). Keep the requested amount stable. On each attempt, reload the account, recheck permissions and the balance, and build a new action.

The callback and its triggers may run more than once. Send email and perform other external work in [observers](/docs/actions/observers) or [commit callbacks](#application-state-and-commit-callbacks), which run after commit and connection release. Ent never retries an unknown commit outcome or an observer failure.

Pass `async (tx) => { ... }` to read the zero-based attempt number from `tx.attempt`. A conflict while opening the transaction can consume an attempt before the callback runs.

### Using actions inside a scope

- Await each independent save before starting the next one. Triggers can still return child changesets. Parallel saves and `Transaction.run()` abort the scope, even when the `Transaction` contains only one action.
- After calling `valid()`, `validX()` or `validWithErrors()`, create a fresh action to save. Standalone validation consumes the prepared action.
- Load Ents inside the current attempt. After a save or direct SQL call, recreate queries and loaders and reload any Ent you plan to edit, delete or use for a `fetchOnDemand` read. Even a cached deferred field requires a current Ent.
- An edit can return a row that no longer matches its default read filter, such as a newly archived record. Result privacy still applies.
- Await every helper, query and save. A failed database query or save aborts the attempt even if you catch the error.

### Writing the same row twice

Within an action and its trigger changesets, Ent checks the table and ID of each existing row it updates or deletes. A second explicit edit or delete of that row aborts the scope. **The check excludes upserts and raw SQL.** An upsert can update an existing row through `ON CONFLICT DO UPDATE` even when another action in the same group edits it.

For example, an upsert can change an account's status while a trigger edits its balance. If both write the balance instead, they can overwrite each other. Starting from 100, a trigger might calculate 70 and the upsert 80. The last write can leave 80 even at serializable isolation. To apply both debits, save the first change, reload the account, then calculate and save the second change to leave 50.

### Composing commands

Use `join: true` for a helper that can run independently or inside another command. When it joins, the outer scope owns the commit and the retry budget.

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

Calling `removeAdmin` alone allows two retries. In this example the outer scope allows none. Nested writes require `join: true` and the same isolation level as the owner. There are no savepoints or independent inner commits.

A generated helper such as `saveXFromID` can fail during its initial load, before the save starts. Let that error escape the transaction callback. If the caller needs to catch it, wrap the whole helper in a joined callback as above. A rejected joined callback fails the writer even if the caller catches the error.

### Requiring a scope and checking the final state

Suppose every team must have an administrator. Two actions can each pass a validator and together remove the last two administrators. Use `validateBeforeCommit` to check the team after **all** saves. Enforce this check everywhere an administrator can be removed or demoted, including bulk updates and background jobs.

Set [`transactionScope: "serializable"`](/docs/ent-schema/actions#transactionscope) on the membership edit action in the schema. Then implement the check on the action class.

```ts
import DB, { Dialect } from "@snowtop/ent/core/db";
import type { ScopeValidationContext } from "@snowtop/ent/action";
import { EditMembershipActionBase } from "../../generated/membership/actions/edit_membership_action_base";

export type { MembershipEditInput } from "../../generated/membership/actions/edit_membership_action_base";

export default class EditMembershipAction extends EditMembershipActionBase {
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

Defining `validateBeforeCommit` alone requires the caller to open a scope. A hand-written action can also implement `requiresTransactionScope()` and return `true` for any write scope or `"serializable" as const` for serializable isolation. These requirements apply to builder saves and trigger children too. If a trigger needs a scope, start it at the parent action.

Ent runs the check once per executed action. Skipped changesets and standalone validation do not schedule checks. Throwing rolls back the whole transaction and discards its callbacks and observers.

Reload the data the check needs. Ent reads bypass caches and run privacy checks again. Both `tx.local` and `tx.readLocal` call their factories on every access. You cannot join another helper or register a commit callback during validation. See [SQL inside a scope](#sql-inside-a-scope) for the query restrictions.

## Reading a consistent snapshot

Use `withReadSnapshot` to load an account and its entries as of the same snapshot, even if another request commits an update between the reads.

```ts
import { withReadSnapshot } from "@snowtop/ent/action";

const page = await withReadSnapshot(async () => {
  const account = await Account.loadX(viewer, accountID);
  const entries = await account.queryEntries().queryEnts();
  return { account, entries };
});
```

A standalone snapshot reports `tx.readOnly` as `true` and `tx.isolationLevel` as `"repeatable read"`. Ent rejects action preparation and saves, and the database enforces read-only SQL. You can handle an expected lookup error from a nested read helper. SQL failures still abort the transaction.

Nested reads reuse an existing snapshot or a serializable writer. Inside a writer the helper sees provisional writes and inherits the writer's permissions, failure handling and cache invalidation. Check `tx.readOnly` for the owner's mode. A read-committed transaction cannot provide a stable snapshot across statements, so `withReadSnapshot` rejects that combination.

## Generated GraphQL mutations

Set `transactionScope` on the actions whose generated mutations need a scope. For example, this schema gives `membershipEdit` a serializable transaction and leaves `membershipCreate` unchanged.

```ts title="src/schema/membership_schema.ts"
import { ActionOperation, BooleanType, EntSchema, UUIDType } from "@snowtop/ent/schema";

export default new EntSchema({
  tableName: "members",
  fields: {
    teamID: UUIDType(),
    admin: BooleanType(),
  },
  actions: [
    { operation: ActionOperation.Create },
    {
      operation: ActionOperation.Edit,
      fields: ["admin"],
      transactionScope: "serializable",
    },
  ],
});
```

The generated resolver opens the scope before loading the membership by ID. It makes one attempt and commits after the save and [final checks](#requiring-a-scope-and-checking-the-final-state), before GraphQL resolves the payload fields. An error in the payload or a later mutation field cannot undo that commit.

Only the schema option generates this wrapper. If you call the action directly, open `withTransactionScope` before loading the row. The generated action checks for serializable isolation even when called from a job or a custom resolver.

If a serializable write scope is already open, the resolver joins it. The outer caller owns the commit and retries. To make several writes atomic, put them in one mutation and [compose the commands](#composing-commands) inside that scope.

## Application state and commit callbacks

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

Use distinct keys for independent data. Include viewer identity in keys for permission-dependent reads. Call `tx.readLocal` again after a write because references you hold can be stale.

Each retry starts with empty stores and discards the previous attempt's callbacks. Ent awaits callbacks in order of first registration and logs failures without retrying committed work. Use a transactional outbox for durable delivery.

## SQL inside a scope

Use `loadCustom`, `loadCustomData` and `loadCustomCount` for read-only queries. These preserve existing readers and can run during final validation.

For direct SQL, including writes and locks, use `tx.query`, `tx.queryAll` or `tx.exec`. Calling `DB.getInstance().getPool()` inside the callback also uses the scope. Previously captured pools, native handles and prepared statements cannot follow the scope. Leave transaction control and connection settings to Ent.

In a PostgreSQL write scope, you can read all the results of a SQL batch. Only rows from the final statement can supply an Ent for an edit or delete, even if every statement is a `SELECT`. If the last statement returns no rows, reload the Ent before editing it.

During `validateBeforeCommit`, both databases enforce read-only mode. SQL passed to `ctx.query`, `loadCustom`, `loadCustomData` or `loadCustomCount` must be a single read that can run as a subquery. Ent rejects any semicolon in the SQL text, even inside a quoted literal or at the end of a statement. Pass values containing semicolons as parameters. Use `await ctx.query("SELECT $1::text AS value", [";"])` on PostgreSQL or `await ctx.query("SELECT ? AS value", [";"])` on SQLite.

## Database differences

| Behavior | PostgreSQL | SQLite |
| --- | --- | --- |
| Default writer | `BEGIN ISOLATION LEVEL SERIALIZABLE` | `BEGIN IMMEDIATE` reserves the writer before the first read |
| Standalone snapshot | `REPEATABLE READ READ ONLY` | `BEGIN` with `PRAGMA query_only = ON` |
| Retryable conflicts | Serialization failure (`40001`) or deadlock (`40P01`) | `SQLITE_BUSY` and its extended codes |
| SQL parameters | `$1`, `$2`, … | `?`, `?`, … |

Only PostgreSQL accepts `isolationLevel: "read committed"`. With this option, every writer must take the same locks before reading the state used for a decision. For example, lock an account with `await tx.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [accountID])` and then load it with Ent. If the account is missing, the query locks no rows. Prefer serializable isolation for decisions based on missing rows.

On SQLite, Ent reserves its single connection across every `await`, including for in-memory databases. Other asynchronous Ent reads and saves on that connection wait for release. Direct synchronous access fails while the connection is reserved. Keep scopes short and avoid waiting for another request that needs the same connection. Ent temporarily disables SQLite's blocking busy timeout and waits asynchronously between retries. It restores the connection settings on release.

PostgreSQL flushes deferred constraint triggers before final checks. SQLite can still reject the commit for a deferred foreign key violation. A failed commit discards callbacks and observers on either database.
