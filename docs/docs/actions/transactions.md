---
sidebar_position: 16
---

# Transactions

- Use [`Transaction`](#basic-usage) to commit several actions' writes together.
- Use [`withTransactionScope`](#transaction-scopes) when a read determines what to write, such as checking a balance before a debit.
- Use [`withReadSnapshot`](#reading-a-consistent-snapshot) when several reads need a consistent view of the data.

## Grouping writes with Transaction {#basic-usage}

`Transaction.run()` prepares the actions, including privacy checks, [triggers](/docs/actions/triggers) and validators, before opening the write transaction. If those reads need to share the transaction, [open a scope](#transaction-scopes) before creating the actions.

Here both contacts are saved together. If either action throws, neither contact is saved.

```ts
import { Transaction } from "@snowtop/ent/action";

const viewer = context.getViewer();
const userId = viewer.viewerID!;
const jon = CreateContactAction.create(viewer, {
  firstName: "Jon",
  lastName: "Snow",
  userId,
});
const arya = CreateContactAction.create(viewer, {
  firstName: "Arya",
  lastName: "Stark",
  userId,
});

await new Transaction(viewer, [jon, arya]).run();
```

### Dependencies between actions

If the user doesn't exist yet, pass the user action's builder as the contact's `userId`. Ent creates the user first and supplies the new ID to the contact.

```ts
import { Transaction } from "@snowtop/ent/action";

const viewer = context.getViewer();
const userAction = CreateUserAction.create(viewer, {
  firstName: "Arya",
  lastName: "Stark",
  emailAddress: "arya@example.com",
  phoneNumber: "+14155550101",
  password,
});
const contactAction = CreateContactAction.create(viewer, {
  firstName: "Needle",
  lastName: "Stark",
  userId: userAction.builder,
});

await new Transaction(viewer, [userAction, contactAction]).run();

const createdUser = await userAction.builder.editedEntX();
const createdContact = await contactAction.builder.editedEntX();
```

### Notes

Use the same viewer type for all actions. When passing a builder, make sure the receiving action's privacy policy allows it, for example with `AllowIfBuilder`.

## Transaction scopes

Open the scope **before the first read**. This keeps the balance check and the debit in the same transaction on the same connection.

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

**Every writer must follow the same rule.** A background job that reads the balance outside the transaction can still overwrite the debit. Keep any shared lock until all actions, jobs and scripts that make this decision have switched.

### Retrying a transaction

Ent defaults to serializable isolation and one attempt. Here `maxRetries: 2` lets Ent repeat the **entire callback** up to twice on a [database conflict](#database-differences). Keep `amount` fixed. Reload the account, check permissions and build fresh actions on each attempt.

The callback and its triggers can run more than once. Send email and perform other external work in [observers](/docs/actions/observers) or [commit callbacks](#application-state-and-commit-callbacks). Ent never retries an unknown commit outcome or an observer failure.

### Using actions inside a scope

- Await each save before starting the next. Triggers can return child changesets. Parallel saves and `Transaction.run()` abort the scope.
- After `valid()` or `validX()`, create a fresh action to save.
- After a save or a [direct SQL call](#sql-inside-a-scope), recreate queries and loaders. Reload older Ents before editing, deleting or reading a `fetchOnDemand` field, even a cached one.
- Await every query and action. A failed database query or save aborts the attempt even if you catch the error.
- `saveXFromID` loads the Ent before the save starts. If you catch a missing-ID error inside the transaction callback, earlier writes can still commit. To roll them back, let the error escape the callback or wrap the call in a [helper that joins the transaction](#composing-commands) and catch the error outside that helper.

:::caution Writing the same row twice
Ent rejects a second explicit edit or delete of the same row within an action and its trigger changesets. The check excludes upserts and raw SQL. An upsert and a trigger can each calculate a debit from the same starting balance and overwrite each other. Save the first change, reload the account, then calculate the second change.
:::

## Reading a consistent snapshot

Use `withReadSnapshot` to read an account and its entries as of the same point in time, even if another request commits a debit between reads.

```ts
import { withReadSnapshot } from "@snowtop/ent/action";

const page = await withReadSnapshot(async () => {
  const account = await Account.loadX(viewer, accountID);
  const entries = await account.queryEntries().queryEnts();
  return { account, entries };
});
```

A standalone snapshot rejects writes and action preparation. Nested reads reuse an existing snapshot or serializable writer. Inside a writer they see its pending changes and inherit its permissions. A read-committed writer cannot provide a stable snapshot.

## Combining operations in one transaction {#composing-commands}

Suppose every team needs at least one administrator. To replace a team's only administrator, demote one member and promote another in the same transaction. Assume the viewer can read and edit both memberships throughout the transaction.

With `join: true`, `setAdmin` starts a transaction when called on its own and reuses the caller's transaction when one is already open.

```ts
import { withTransactionScope } from "@snowtop/ent/action";

function setAdmin(membershipID: string, admin: boolean) {
  return withTransactionScope(
    () => EditMembershipAction.saveXFromID(viewer, membershipID, { admin }),
    { join: true, maxRetries: 2 },
  );
}

await withTransactionScope(async () => {
  await setAdmin(departingID, false);
  await setAdmin(replacementID, true);
});
```

On its own, `setAdmin` allows two retries. Here the outer `withTransactionScope` controls when both edits commit and allows no retries. The scopes must use the same isolation level. If either call throws, even during the initial ID lookup, the whole transaction fails.

### Requiring a scope and checking the final state

Between the two saves, the team briefly has no administrator. A check at that point would reject the replacement. Use `validateBeforeCommit` to check **after all saves**. Apply the rule everywhere an administrator can be removed or demoted, including bulk updates and jobs.

Set [`transactionScope`](/docs/ent-schema/actions#transactionscope) on the edit action to require serializable isolation.

- When calling the action **directly from TypeScript**, wrap both the lookup and the save in `withTransactionScope`, as [`setAdmin` does above](#composing-commands).
- The [generated GraphQL mutation](#generated-graphql-mutations) opens the scope automatically or joins an existing serializable write transaction.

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

After running codegen, add `validateBeforeCommit` to the [edit action](/docs/actions/edit-action). Use `Membership.loadCustomCount()` to count the team's administrators.

Ent automatically runs the query in the same transaction as the saves, even if the viewer has no request context. Passing `this.viewer.context` lets Ent clear the request cache after commit.

```ts title="src/ent/membership/actions/edit_membership_action.ts"
import { query } from "@snowtop/ent";
import { Membership } from "../..";
import { EditMembershipActionBase } from "../../generated/membership/actions/edit_membership_action_base";

export type { MembershipEditInput } from "../../generated/membership/actions/edit_membership_action_base";

export default class EditMembershipAction extends EditMembershipActionBase {
  async validateBeforeCommit() {
    const count = await Membership.loadCustomCount(
      query.And(
        query.Eq("team_id", this.membership.teamId),
        query.Eq("admin", true),
      ),
      this.viewer.context,
    );
    if (count === 0) {
      throw new Error("A team must have an administrator");
    }
  }
}
```

In the replacement example, Ent calls `validateBeforeCommit` twice, once for each edit. Both checks see the new administrator. If you demote the last administrator without promoting a replacement, the count is zero. The check throws and Ent rolls back the edit without running [commit callbacks](#application-state-and-commit-callbacks) or [observers](/docs/actions/observers).

`this.membership` is the membership **before the edit**. The action can change only `admin`, so the team ID stays the same. Ent exposes the schema field `teamID` as `teamId` on the membership. [Query clauses](/docs/advanced-topics/clause) such as `query.Eq` use the database column name, `team_id`.

`loadCustomCount()` counts matching rows without applying each membership's privacy policy, so administrators hidden from the viewer still count. To check whether the viewer can see a particular membership, use `Membership.load(viewer, id)`. During final validation, it bypasses caches and reapplies the privacy policy.

Ent runs the check only for actions it executes. Calling `valid()` or `validX()` alone checks the input without saving, so `validateBeforeCommit` never runs. During final validation you can read through Ent or [direct SQL](#sql-inside-a-scope), but you cannot write, call a helper that joins the transaction or register commit callbacks.

## Generated GraphQL mutations

The schema above gives `membershipEdit` a serializable scope and leaves `membershipCreate` unchanged. The resolver opens the scope before loading the membership by ID. It makes one attempt and commits after final checks, before GraphQL resolves payload fields. Errors in the payload or a later mutation cannot undo that commit.

If a serializable write transaction is already open, the resolver joins it. To commit several writes together, expose one mutation that [combines the operations](#composing-commands).

Defining `validateBeforeCommit` alone requires a scope. Only the `transactionScope` schema option tells the generated resolver to open one. Handwritten actions can return `true` or `"serializable" as const` from `requiresTransactionScope()`. These requirements apply to builders and trigger children too.

Ent rejects `transactionScope` with `__canFailBETA: true`. A failed save must abort its scope, even when a nullable mutation would normally return `null`.

## Advanced usage

### Application state and commit callbacks

Use the callback argument or `getTransactionScope()` from `@snowtop/ent/action`. Outside a scope the getter returns `undefined`.

| Member | Behavior |
| --- | --- |
| `tx.attempt` | Zero-based attempt number. A conflict during startup can consume an attempt. |
| `tx.local(key, create)` | One value per key per attempt, shared by joined helpers. |
| `tx.readLocal(key, create)` | Recreated after a save or direct SQL in a writer. |
| `tx.afterCommit(key, callback)` | The last callback for each key runs after commit and connection release, before action observers. |

```ts
import type { ID } from "@snowtop/ent";

const changedTeams = Symbol("changed teams");

await withTransactionScope(async (tx) => {
  const teams = tx.local(changedTeams, () => new Set<ID>());
  const member = await setAdmin(membershipID, true);
  teams.add(member.teamId);
  tx.afterCommit(changedTeams, () => invalidateTeams([...teams]));
});
```

If a callback needs a value from a particular save, [capture it inside the scope](/docs/actions/observers#reading-the-saved-ent) before the next write.

Include viewer identity in keys for permission-dependent reads. Both stores call their factories on every access during final validation. Retries discard prior callbacks. Ent logs callback failures. Use a transactional outbox for durable delivery.

### SQL inside a scope

Use `loadCustom`, `loadCustomData` or `loadCustomCount` for reads. For example, if you load a membership and then count the team's administrators with `loadCustomCount`, you can still pass that membership to the edit action. You can also reuse queries and loaders you created in the same scope before the count.

Use `tx.query`, `tx.queryAll` or `tx.exec` for direct SQL, including writes and locks. In a write transaction, Ent treats every such call as a possible write, even a `SELECT`. After the call, recreate earlier queries and loaders. Reload any previously loaded Ent before editing it, deleting it or reading a `fetchOnDemand` field.

Obtain any database pool inside the callback. Leave transaction control and connection settings to Ent.

After a successful write transaction, Ent clears the request caches it encountered. Pass the context to custom reads. A scope using only direct SQL cannot discover a request cache. If it changes cached data, clear that cache after commit with `context.cache?.clearCache()`.

In a PostgreSQL batch, only rows from the final statement can supply mutation inputs. If it returns no rows, reload the Ent.

If a final check needs SQL, accept `ctx: ScopeValidationContext` in `validateBeforeCommit` and call `ctx.query()`. Import the type from `@snowtop/ent/action`. Direct SQL bypasses Ent privacy policies.

During final validation, `ctx.query` and custom SQL reads must be a single read usable as a subquery. Ent rejects semicolons anywhere in the SQL text, including quoted literals. Bind values containing semicolons as parameters.

### Database differences

| Behavior | PostgreSQL | SQLite |
| --- | --- | --- |
| Default writer | `SERIALIZABLE` | `BEGIN IMMEDIATE` |
| Standalone snapshot | `REPEATABLE READ READ ONLY` | `BEGIN` with `query_only` |
| Retryable conflicts | `40001` and `40P01` | `SQLITE_BUSY` and its extended codes |
| SQL parameters | `$1`, `$2`, … | `?`, `?`, … |

Only PostgreSQL accepts `isolationLevel: "read committed"`. Every writer must acquire the same locks before reading the state used for a decision. A `SELECT … FOR UPDATE` that finds no row locks no row. PostgreSQL flushes deferred constraints before final checks.

SQLite reserves one connection across every `await`. Other asynchronous Ent requests on it wait for release. Synchronous access fails while reserved. Keep scopes short. A deferred foreign key can still fail at commit.
