---
sidebar_position: 10
---

# Observers

Use an observer to send a confirmation email, publish an event or call another service after a write commits. Ent calls `observe()` after releasing the connection. A rollback discards the callbacks. An observer error cannot undo a commit.

Keep `getObservers()` free of side effects. Ent can call it before commit to decide which results to refresh. A [transaction retry](/docs/actions/transactions#retrying-a-transaction) can repeat that step. Perform external work in `observe()`.

## Reading the saved result

On PostgreSQL, `builder.editedEnt()` and `builder.editedEntX()` in an observer read the row as it stood after the action and its trigger changesets finished. Ent refreshes the row on the writing connection, including changes made by ordinary database `AFTER` triggers. The usual result privacy checks still apply.

For example, suppose an action inserts a balance of 100 and a trigger changeset reduces it to 80. A later save in the same transaction reduces it to 50. After commit, the first observer sees 80 through its builder. Load the entity by ID for the latest balance.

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
