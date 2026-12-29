---
sidebar_position: 10
---

# Observers

Use an observer to send a confirmation email, publish an event or call another service after a write commits. Ent calls `observe()` after releasing the connection. A rollback discards the callbacks. An observer error cannot undo a commit.

## Reading the saved Ent

In an observer, `builder.editedEnt()` and `builder.editedEntX()` use the row captured by the action. They don't reload it after commit. On PostgreSQL, `RETURNING` can capture the row before a trigger changeset or a database `AFTER` trigger updates it. On SQLite, Ent reloads inserted and updated rows during the save.

For example, an action inserts an account with a balance of 100. A trigger changeset runs an SQL update that reduces the balance to 80. A second save in the same transaction reduces it to 50. The first action's observer can still see 100 on PostgreSQL or 80 in a SQLite transaction scope.

**For the current balance**, load the account by ID inside `observe()`. Suppose the trigger also activates the account and the viewer can read only active accounts. On PostgreSQL, `builder.editedEnt()` can return `null` for the captured inactive row even though the committed account is visible. In that case, `builder.editedEntX()` throws.

Use the account ID if you already know it. Ent also generates `builder.getEntID()` when the `id` field has `defaultValueOnCreate`, as in this example.

```ts
const id = await builder.getEntID();
const current = await Account.load(builder.viewer, id);
if (current) {
  await sendBalanceUpdate(current.id, current.balance);
}
```

`Account.load()` applies default filters and checks the current row against the viewer's read policy. This example uses the action's viewer (`builder.viewer`), which can differ from the viewer returned by [`viewerForEntLoad`](/docs/actions/viewer-ent-load).

Here the observer reads 50 unless another transaction changes the balance before the load. If the account was deleted or is no longer visible, the load returns `null`.

**For the balance after the first save**, capture the value returned by `saveX()` inside [`withTransactionScope`](/docs/actions/transactions#transaction-scopes). Use the callback argument `tx` to [send it after commit](/docs/actions/transactions#application-state-and-commit-callbacks). This sends 80 even though the final balance is 50.

```ts
const { id, balance } = await action.saveX();
tx.afterCommit(Symbol("balance update"), () => sendBalanceUpdate(id, balance));
```

## Observer Interface

```ts
export interface Observer<
  TEnt extends Ent<TViewer>,
  TBuilder extends Builder<TEnt, TViewer, TExistingEnt>,
  TViewer extends Viewer = Viewer,
  TInput extends Data = Data,
  TExistingEnt extends TMaybleNullableEnt<TEnt> = MaybeNull<TEnt>,
> {
  observe(builder: TBuilder, input: TInput): void | Promise<void>;
}
```

## Example

Here's an example in action:

```ts title="src/ent/user/actions/create_user_action.ts"
export default class CreateUserAction extends CreateUserActionBase {

  getObservers() {
    return [
      {
        observe: (_builder: UserBuilder<UserCreateInput, Viewer>, input: UserCreateInput): void => {
          let email = input.emailAddress;
          let firstName = input.firstName;
          FakeComms.send({
            from: "noreply@foo.com",
            to: email,
            subject: `Welcome, ${firstName}!`,
            body: `Hi ${firstName}, thanks for joining fun app!`,
            mode: Mode.EMAIL,
          });
        },
      },
      new EntCreationObserver(),
    ];
  }
}

// reusable observer that can be used across all objects
export class EntCreationObserver<
  TEnt extends Ent<TViewer>,
  TViewer extends Viewer = Viewer,
> {
  async observe(builder: Builder<TEnt, TViewer>) {
    if (!builder.editedEnt) {
      return;
    }
    let ent = await builder.editedEnt();
    if (ent) {
      FakeLogger.log(`ent ${builder.ent.name} created with id ${ent.id}`);
    }
  }
}
```

We have 2 observers that are run when a User is created:

* Confirmation email being sent to user welcoming them
* Ent is logged as being created
