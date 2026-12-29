import { getTransactionState } from "../core/transaction_context";
import { Ent, Viewer, Data } from "../core/base";
import { Action, Changeset } from "./action";
import { ComplexExecutor } from "./executor";
import { EntBuilder } from "./experimental_action";

type MaybeNull<T extends Ent> = T | null;
type TMaybleNullableEnt<T extends Ent> = T | MaybeNull<T>;

type ActionAny<
  TEnt extends Ent<TViewer>,
  TViewer extends Viewer,
  TInput extends Data,
  TExistingEnt extends TMaybleNullableEnt<TEnt> = MaybeNull<TEnt>,
> = Action<
  TEnt,
  EntBuilder<TEnt, TViewer, TInput, TExistingEnt>,
  TViewer,
  TInput,
  TExistingEnt
>;

export class Transaction<TViewer extends Viewer = Viewer> {
  constructor(
    private viewer: TViewer,
    // independent operations
    private actions: ActionAny<any, TViewer, Data>[], // TODO ops for different types of transaction
  ) {}

  async run() {
    const state = getTransactionState();
    if (state) {
      if (this.actions.length > 1) {
        throw state.fail(new Error("save independent root actions sequentially inside withTransactionScope"));
      }
      if (this.actions.length) {
        const changeset = await this.actions[0].changeset();
        await changeset.executor().execute();
      }
      return;
    }
    const changesets: Changeset[] = [];
    await Promise.all(
      this.actions.map(async (action) => {
        const c = await action.changeset();
        changesets.push(c);
      }),
    );

    const executor = new ComplexExecutor(
      this.viewer,
      "", // no placeholder, no opers
      [],
      new Map(),
      changesets,
    );
    await executor.execute();
  }
}
