import { getContextCache } from "../core/context";
import {
  assertReader,
  getTransactionState,
  preparingAction,
  readVersion,
  type TransactionAttempt,
} from "../core/transaction_context";
import { ID, Ent, Viewer, Context, Data } from "../core/base";
import { logQuery } from "../core/ent";
import { Changeset, Executor, Observer } from "../action/action";
import { Builder, WriteOperation } from "../action";
import { OrchestratorOptions } from "./orchestrator";
import DB, { Client, Dialect, Queryer, Sqlite, SyncClient } from "../core/db";
import { log } from "../core/logger";
import { TopologicalGraph } from "./topological_sort";
import {
  ConditionalNodeOperation,
  ConditionalOperation,
  DataOperation,
} from "./operations";

// private to ent
export class ListBasedExecutor<T extends Ent> implements Executor {
  readonly read = readVersion();
  private idx: number = 0;
  public builder?: Builder<Ent> | undefined;
  constructor(
    private viewer: Viewer,
    public placeholderID: ID,
    private operations: DataOperation<T>[],
    private options?: OrchestratorOptions<T, Data, Viewer>,
    private complexOptions?: ComplexExecutorOptions,
  ) {
    this.builder = options?.builder;
  }
  private lastOp: DataOperation<T> | undefined;
  private createdEnt: T | null = null;
  private changedOps?: Map<ID, WriteOperation>;

  resolveValue(val: ID): Ent | null {
    if (val === this.placeholderID && val !== undefined) {
      return this.createdEnt;
    }

    return null;
  }

  builderOpChanged(builder: Builder<any>): boolean {
    const v = this.changedOps?.get(builder.placeholderID);
    return v !== undefined && v !== builder.operation;
  }

  [Symbol.iterator]() {
    return this;
  }

  // returns true and null|undefined when done
  next(): IteratorResult<DataOperation<T>> {
    let createdEnt = getCreatedEnt(this.viewer, this.lastOp);
    if (createdEnt) {
      this.createdEnt = createdEnt;
    }
    this.changedOps = trackChangedOperation(this.lastOp, this.changedOps);

    const done = this.idx >= this.operations.length;
    const op = maybeChangeOp(this.operations[this.idx], this.complexOptions);

    this.idx++;
    this.lastOp = op;

    if (done || op === undefined) {
      return {
        value: op,
        done: true,
      };
    }
    return {
      value: op,
    };
  }

  private observers?: Observer<T, Builder<T>>[];

  async prepareObservers(queryer: Queryer) {
    const action = this.options?.action;
    if (!action?.getObservers) {
      return;
    }
    const node = this.operations.find(
      (op) => op.refreshRow && op.returnedRow?.(),
    );
    if (!node?.refreshRow) {
      return;
    }
    // Discover observers once. A broken observer factory must not abort a save.
    try {
      this.observers = action.getObservers();
    } catch (error) {
      this.observers = [];
      log("error", error);
    }
    if (this.observers.length) {
      // PostgreSQL RETURNING precedes AFTER triggers and sibling changesets.
      // Capture this graph's result before a later save can change it again.
      await node.refreshRow(queryer);
    }
  }

  async executeObservers() {
    const action = this.options?.action;
    if (!this.options || !action) {
      return;
    }
    const observers = this.observers ?? action.getObservers?.();
    if (!observers?.length) {
      return;
    }

    const builder = this.options.builder;
    await Promise.all(
      observers.map(async (observer) => {
        try {
          await observer.observe(builder, action.getInput());
        } catch (err) {
          // TODO we eventually want a global observer error handler so that this can be logged or whatever...
          // TODO https://github.com/lolopinto/ent/issues/1429
        }
      }),
    );
  }

  async execute(): Promise<void> {
    await executeOperations(this, this.viewer.context);
  }

  preFetch?(queryer: Queryer, context: Context): Promise<void> {
    return runFetches(this.operations, "preFetch", queryer, context);
  }

  postFetch?(queryer: Queryer, context: Context): Promise<void> {
    return runFetches(this.operations, "postFetch", queryer, context);
  }
}

async function runFetches(
  items: Pick<Executor, "preFetch" | "postFetch">[],
  method: "preFetch" | "postFetch",
  queryer: Queryer,
  context: Context,
) {
  let pending: Promise<void>[] | undefined;
  for (const item of items) {
    const fetch = item[method];
    if (fetch) {
      pending ??= [];
      pending.push(fetch.call(item, queryer, context));
    }
  }
  if (pending) {
    await Promise.all(pending);
  }
}

function getCreatedEnt<T extends Ent>(
  viewer: Viewer,
  op: DataOperation<T> | undefined,
): T | null {
  if (op && op.createdEnt) {
    return op.createdEnt(viewer);
  }
  return null;
}

function trackChangedOperation<T extends Ent>(
  op: DataOperation<T> | undefined,
  changedOps?: Map<ID, WriteOperation>,
) {
  const update = op?.updatedOperation?.();
  if (update && update.builder.operation !== update.operation) {
    changedOps ??= new Map();
    changedOps.set(update.builder.placeholderID, update.operation);
  }
  return changedOps;
}

interface ComplexExecutorOptions {
  conditionalOverride: boolean;
  builder: Builder<any, any>;
}

export class ComplexExecutor<T extends Ent> implements Executor {
  readonly read = readVersion();
  private idx: number = 0;
  private mapper?: Map<ID, Ent>;
  private lastOp: DataOperation<Ent> | undefined;
  private allOperations: DataOperation<Ent>[] = [];
  private executors: Executor[] = [];
  private changedOps?: Map<ID, WriteOperation>;
  public builder?: Builder<Ent> | undefined;

  constructor(
    private viewer: Viewer,
    public placeholderID: ID,
    operations: DataOperation<T>[],
    dependencies: Map<ID, Builder<T>>,
    changesets: Changeset[],
    options?: OrchestratorOptions<T, Data, Viewer>,
    private complexOptions?: ComplexExecutorOptions,
  ) {
    this.builder = options?.builder;

    const graph = new TopologicalGraph();

    const changesetMap: Map<string, Changeset> = new Map();

    const impl = (c: Changeset) => {
      changesetMap.set(c.placeholderID.toString(), c);

      graph.addNode(c.placeholderID.toString());
      if (c.dependencies) {
        for (let [_, builder] of c.dependencies) {
          // dependency should go first...
          graph.addEdge(
            builder.placeholderID.toString(),
            c.placeholderID.toString(),
          );
        }
      }

      if (c.changesets) {
        c.changesets.forEach((c2) => {
          impl(c2);
        });
      }
    };
    let localChangesets = new Map<ID, Changeset>();
    changesets.forEach((c) => localChangesets.set(c.placeholderID, c));

    // create a new changeset representing the source changeset with the simple executor
    impl({
      viewer: this.viewer,
      placeholderID: this.placeholderID,
      changesets: changesets,
      dependencies: dependencies,
      executor: () => {
        return new ListBasedExecutor(
          this.viewer,
          this.placeholderID,
          operations,
          options,
        );
      },
    });

    // use a set to handle repeated ops because of how the executor logic currently works
    // TODO: can this logic be rewritten to not have a set yet avoid duplicates?
    let nodeOps: Set<DataOperation<Ent>> = new Set();
    let remainOps: Set<DataOperation<Ent>> = new Set();

    const sorted = graph.topologicalSort();
    sorted.forEach((node) => {
      let c = changesetMap.get(node);

      if (!c) {
        // phew. expect it to be handled somewhere else
        // we can just skip it and expect the resolver to handle this correctly
        // this means it's not a changeset that was created by this ent and can/will be handled elsewhere
        if (dependencies.has(node)) {
          return;
        }
        throw new Error(
          `trying to do a write with incomplete mutation data ${node}. current node: ${placeholderID}`,
        );
      }

      // get ordered list of ops
      let executor = c.executor();
      for (let op of executor) {
        if (op.createdEnt) {
          nodeOps.add(op);
        } else {
          remainOps.add(op);
        }
      }

      // only add executors that are part of the changeset to what should be tracked here
      // or self.
      if (
        localChangesets.has(c.placeholderID) ||
        c.placeholderID === placeholderID
      ) {
        this.executors.push(executor);
      }
    });
    // get all the operations and put node operations first
    this.allOperations = [...nodeOps, ...remainOps];
  }

  [Symbol.iterator]() {
    return this;
  }

  private handleCreatedEnt() {
    if (!this.lastOp) {
      return;
    }
    let createdEnt = getCreatedEnt(this.viewer, this.lastOp);
    if (!createdEnt) {
      return;
    }
    const placeholderID = this.lastOp.placeholderID;
    if (!placeholderID) {
      throw new Error(
        `op ${this.lastOp} which implements getCreatedEnt doesn't have a placeholderID`,
      );
    }

    this.mapper ??= new Map();
    this.mapper.set(placeholderID, createdEnt);
  }

  next(): IteratorResult<DataOperation<Ent>> {
    this.handleCreatedEnt();
    this.changedOps = trackChangedOperation(this.lastOp, this.changedOps);

    const done = this.idx >= this.allOperations.length;
    const op = maybeChangeOp(this.allOperations[this.idx], this.complexOptions);
    this.idx++;

    this.lastOp = op;

    if (done || op === undefined) {
      return {
        value: op,
        done: true,
      };
    }

    return { value: op };
  }

  resolveValue(val: ID): Ent | null {
    const ent = this.mapper?.get(val);
    if (ent) {
      return ent;
    }
    for (const c of this.executors) {
      const ent = c.resolveValue(val);
      if (ent) {
        return ent;
      }
    }
    return null;
  }

  builderOpChanged(builder: Builder<any>): boolean {
    const v = this.changedOps?.get(builder.placeholderID);
    return v !== undefined && v !== builder.operation;
  }

  private shouldObserve(executor: Executor) {
    return !executor.builder || !this.builderOpChanged(executor.builder);
  }

  async prepareObservers(queryer: Queryer) {
    // All refreshes share one PostgreSQL connection.
    for (const executor of this.executors) {
      if (this.shouldObserve(executor)) {
        await executor.prepareObservers?.(queryer);
      }
    }
  }

  async executeObservers() {
    await Promise.all(
      this.executors.map((executor) => {
        if (this.shouldObserve(executor)) {
          return executor.executeObservers?.();
        }
      }),
    );
  }

  async execute(): Promise<void> {
    await executeOperations(this, this.viewer.context);
  }

  preFetch?(queryer: Queryer, context: Context): Promise<void> {
    return runFetches(this.executors, "preFetch", queryer, context);
  }

  postFetch?(queryer: Queryer, context: Context): Promise<void> {
    return runFetches(this.executors, "postFetch", queryer, context);
  }
}

function isSyncClient(client: Client): client is SyncClient {
  return (client as SyncClient).execSync !== undefined;
}

async function writeOperations(
  executor: Executor,
  client: Queryer,
  context?: Context,
  operations?: DataOperation<Ent>[],
  state?: TransactionAttempt,
) {
  const targets = state && new Set<string>();
  for (const operation of executor) {
    if (operation.shortCircuit?.(executor)) {
      continue;
    }
    operations?.push(operation);
    operation.resolve?.(executor);
    const target = targets && operation.transactionWriteTarget?.();
    if (targets && target) {
      const key = JSON.stringify(target);
      if (targets.has(key)) {
        throw new Error(
          "multiple writes to the same row in a single action graph",
        );
      }
      targets.add(key);
    }
    await operation.performWrite(client, context);
    if (state && !state.executedBuilders.has(operation.builder)) {
      // A silently denied edit still returns the existing row. Its result
      // needs a fresh read after invalidation, but it has no write to check.
      state.executedBuilders.add(operation.builder);
      if (operation.skipped) {
        continue;
      }
      const action = operation.builder.orchestrator.__getOptions().action;
      if (action?.validateBeforeCommit) {
        state.validators.add(action);
      }
    }
  }
}

async function executeScoped(
  state: TransactionAttempt,
  executor: Executor,
  context?: Context,
  trackOps?: true,
) {
  state.assertWritable();
  if (
    state.executing ||
    preparingAction() ||
    (state.root !== undefined && state.root !== executor.placeholderID)
  ) {
    throw new Error("execute the prepared root action before starting another");
  }
  state.executing = true;
  getContextCache(context);
  const operations: DataOperation<Ent>[] = [];
  await executor.preFetch?.(state.framework, context);
  await writeOperations(
    executor,
    state.framework,
    context,
    trackOps ? operations : undefined,
    state,
  );
  state.invalidate();
  if (DB.getDialect() === Dialect.Postgres) {
    await executor.prepareObservers?.(state.framework);
  }
  await executor.postFetch?.(state.framework, context);
  if (executor.executeObservers) {
    state.afterCommit.push(() => executor.executeObservers!());
  }
  state.root = undefined;
  state.executing = false;
  return operations;
}

export async function executeOperations(
  executor: Executor,
  context?: Context,
  trackOps?: true,
) {
  assertReader(executor.read);
  const state = getTransactionState();
  if (state) {
    return state.track(executeScoped(state, executor, context, trackOps));
  }
  const client = await DB.getInstance().getNewClient();

  const operations: DataOperation<Ent>[] = [];
  let transactionOpen = false;
  let releaseError: Error | boolean | undefined;
  try {
    if (executor.preFetch) {
      await executor.preFetch(client, context);
    }

    if (isSyncClient(client)) {
      const write = () => {
        for (const operation of executor) {
          if (operation.shortCircuit && operation.shortCircuit(executor)) {
            continue;
          }
          if (trackOps) {
            operations.push(operation);
          }
          if (operation.resolve) {
            operation.resolve(executor);
          }
          operation.performWriteSync(client, context);
        }
      };
      if (client instanceof Sqlite) {
        await client.whenAvailable(() => client.runInTransaction(write));
      } else {
        client.runInTransaction(write);
      }
    } else {
      logQuery("BEGIN", []);
      await client.query("BEGIN");
      transactionOpen = true;
      await writeOperations(
        executor,
        client,
        context,
        trackOps ? operations : undefined,
      );
      await executor.prepareObservers?.(client);
      logQuery("COMMIT", []);
      await client.query("COMMIT");
      transactionOpen = false;
    }

    // Reads through the pool may have seen the old state between the last
    // write and COMMIT. Invalidate before post-fetch hooks and observers.
    context?.cache?.clearCache();
    if (executor.postFetch) {
      await executor.postFetch(client, context);
    }
  } catch (e) {
    releaseError = e instanceof Error ? e : true;
    if (transactionOpen) {
      try {
        logQuery("ROLLBACK", []);
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        log("error", rollbackError);
      }
    }
    // Discard any values read from the failed transaction.
    context?.cache?.clearCache();
    log("error", e);
    throw e;
  } finally {
    try {
      await client.release(releaseError);
    } catch (cleanupError) {
      if (releaseError === undefined) {
        throw cleanupError;
      }
      log("error", cleanupError);
    }
  }

  if (executor.executeObservers) {
    try {
      await executor.executeObservers();
    } catch (e) {}
  }
  return operations;
}

function maybeChangeOp<T extends Ent = Ent>(
  op: DataOperation<T> | undefined,
  complexOptions?: ComplexExecutorOptions,
): DataOperation<T> | undefined {
  if (
    !op ||
    !complexOptions?.conditionalOverride ||
    op instanceof ConditionalNodeOperation
  ) {
    return op;
  }
  if (op.createdEnt) {
    return new ConditionalNodeOperation(op, complexOptions.builder);
  } else {
    return new ConditionalOperation(op, complexOptions.builder);
  }
}
