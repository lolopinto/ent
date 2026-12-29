import {
  assertFresh,
  assertReader,
  getTransactionState,
  preparingAction,
  readVersion,
  runActionExecution,
  validationOnly,
} from "../core/transaction_context";
import {
  ID,
  Data,
  Ent,
  Viewer,
  LoadEntOptions,
  PrivacyEnt,
  PrivacyError,
  PrivacyPolicy,
  CreateRowOptions,
} from "../core/base";
import {
  loadEdgeDatas,
  loadRow,
  applyPrivacyPolicyForRow,
  parameterizedQueryOptions,
  loadEdgeData,
} from "../core/ent";
import { jsonStorage, type JSONStorage } from "../core/query_expression";
import {
  getFields,
  SchemaInputType,
  Field,
  getTransformedUpdateOp,
  SQLStatementOperation,
  TransformedUpdateOperation,
  FieldInfoMap,
  getFieldsWithEditPrivacy,
  getFieldsForCreateAction,
} from "../schema/schema";
import {
  Changeset,
  ChangesetOptions,
  Executor,
  Validator,
} from "../action/action";
import {
  AssocEdgeInputOptions,
  DataOperation,
  EdgeOperation,
  EditNodeOperation,
  DeleteNodeOperation,
  EditNodeOptions,
  AssocEdgeOptions,
  ConditionalOperation,
  ConditionalNodeOperation,
  NoOperation,
} from "./operations";
import { WriteOperation, Builder, Action } from "../action";
import { applyPrivacyPolicy, applyPrivacyPolicyX } from "../core/privacy";
import { isBuilder } from "./privacy";
import { ListBasedExecutor, ComplexExecutor } from "./executor";
import { memoizeNoArgs } from "../core/memoize";
import { log } from "../core/logger";
import { Trigger } from "./action";
import * as clause from "../core/clause";
import { keyEq } from "../core/loaders/object_loader";
import { isPromise } from "util/types";
import { RawQueryOperation } from "./operations";

type MaybeNull<T extends Ent> = T | null;
type TMaybleNullableEnt<T extends Ent> = T | MaybeNull<T>;

function invalidFieldError(fieldName: string, value: any): Error {
  let description: string;
  try {
    description = `${value}`;
  } catch {
    // Null-prototype records (and lists containing them) cannot be coerced
    // to strings. Diagnostic formatting must not hide a validation failure.
    description = "[unprintable value]";
  }
  return new Error(`invalid field ${fieldName} with value ${description}`);
}

export interface OrchestratorOptions<
  TEnt extends Ent<TViewer>,
  TInput extends Data,
  TViewer extends Viewer,
  TExistingEnt extends TMaybleNullableEnt<TEnt> = MaybeNull<TEnt>,
> {
  viewer: TViewer;
  operation: WriteOperation;
  tableName: string;
  // should we make it nullable for delete?
  loaderOptions: LoadEntOptions<TEnt, TViewer>;
  // key, usually 'id' that's being updated
  key: string;

  builder: Builder<TEnt, TViewer, TExistingEnt>;
  action?: Action<TEnt, Builder<TEnt, TViewer>, TViewer, TInput>;
  schema: SchemaInputType;
  editedFields(): Map<string, any> | Promise<Map<string, any>>;
  // Defaults remain visible to hooks. defaultKeys identifies computed internal
  // or onlyUpdateIfOtherFieldsBeingSet_BETA values that must not initiate edits.
  // Ordinary editable defaults retain their ability to initiate a write.
  // Transformed data in the same update is explicit and is not included.
  updateInput?: (
    data: TInput,
    operation?: WriteOperation,
    defaultKeys?: ReadonlySet<string>,
  ) => void;

  // mapping of column to expressions to use
  // if set and a column exists, we use the expression here instead of the given expression in the sql query
  // for now, only works in an `UPDATE` query i.e. with operation === WriteOperation.Insert
  // if passed with a different operation type, it throws an Error
  // any value provided in editedFields for this value is ignored and we assume the right thing is done with said expression

  // TODO ability to get expression value, parse it and update it
  // e.g. if somehow there's a promotion if you play your 1000th game (which costs 5 tokens),
  // we increase your balance by 1000000 after the cost of the ticket
  // or we completely use your balance or something
  expressions?: Map<string, clause.Clause>;
  fieldInfo: FieldInfoMap;
}

interface edgeInputDataOpts<
  TEnt extends Ent<TViewer>,
  TViewer extends Viewer = Viewer,
> {
  edgeType: string;
  id: Builder<TEnt, TViewer> | ID; // when an OutboundEdge, this is the id2, when an inbound edge, this is the id1
  nodeType?: string; // expected to be set for WriteOperation.Insert and undefined for WriteOperation.Delete
  options?: AssocEdgeInputOptions;
}

// hmm is it worth having multiple types here or just having one?
// we have one type here instead
export interface EdgeInputData<TViewer extends Viewer = Viewer>
  extends edgeInputDataOpts<any, TViewer> {
  isBuilder(id: Builder<any, TViewer> | ID): id is Builder<any, TViewer>;
}

export enum edgeDirection {
  inboundEdge,
  outboundEdge,
}

interface internalEdgeInputData<
  TEnt extends Ent<TViewer>,
  TViewer extends Viewer = Viewer,
> extends edgeInputDataOpts<TEnt, TViewer> {
  direction: edgeDirection;
}

class edgeInputData<TViewer extends Viewer = Viewer>
  implements EdgeInputData<TViewer>
{
  direction: edgeDirection;
  edgeType: string;
  id: Builder<any, TViewer> | ID;
  nodeType?: string;
  options?: AssocEdgeInputOptions;

  constructor(opts: internalEdgeInputData<any, TViewer>) {
    Object.assign(this, opts);
  }

  isBuilder(id: Builder<any, TViewer> | ID): id is Builder<any, TViewer> {
    return (id as Builder<any, TViewer>).placeholderID !== undefined;
  }
}

type IDMap<TViewer extends Viewer = Viewer> = Map<ID, edgeInputData<TViewer>>;
type OperationMap<TViewer extends Viewer = Viewer> = Map<
  WriteOperation,
  IDMap<TViewer>
>;
// this is a map of
// edgeType : {
//   WriteOperation: {
//     id: {
//       id input
//     }
//   }
// }
type EdgeMap<TViewer extends Viewer = Viewer> = Map<
  string,
  OperationMap<TViewer>
>;

function getViewer(viewer: Viewer) {
  if (!viewer.viewerID) {
    return "Logged out Viewer";
  } else {
    return `Viewer with ID ${viewer.viewerID}`;
  }
}

class EntCannotCreateEntError extends Error implements PrivacyError {
  privacyPolicy: PrivacyPolicy;
  constructor(privacyPolicy: PrivacyPolicy, action: Action<Ent, Builder<Ent>>) {
    let msg = `${getViewer(action.viewer)} does not have permission to create ${
      action.builder.ent.name
    }`;
    super(msg);
    this.privacyPolicy = privacyPolicy;
  }
}

class EntCannotEditEntError extends Error implements PrivacyError {
  privacyPolicy: PrivacyPolicy;
  constructor(
    privacyPolicy: PrivacyPolicy,
    action: Action<Ent, Builder<Ent>>,
    ent: Ent,
  ) {
    let msg = `${getViewer(action.viewer)} does not have permission to edit ${
      ent.constructor.name
    }`;
    super(msg);
    this.privacyPolicy = privacyPolicy;
  }
}

class EntCannotEditEntFieldError extends Error implements PrivacyError {
  privacyPolicy: PrivacyPolicy;
  constructor(
    privacyPolicy: PrivacyPolicy,
    viewer: Viewer,
    field: string,
    ent: Ent,
  ) {
    let msg = `${getViewer(
      viewer,
    )} does not have permission to edit field ${field} in ${
      ent.constructor.name
    }`;
    super(msg);
    this.privacyPolicy = privacyPolicy;
  }
}

class EntCannotDeleteEntError extends Error implements PrivacyError {
  privacyPolicy: PrivacyPolicy;
  constructor(
    privacyPolicy: PrivacyPolicy,
    action: Action<Ent, Builder<Ent>>,
    ent: Ent,
  ) {
    let msg = `${getViewer(action.viewer)} does not have permission to delete ${
      ent.constructor.name
    }`;
    super(msg);
    this.privacyPolicy = privacyPolicy;
  }
}

interface fieldsInfo {
  editedData: Data;
  schemaFields: Map<string, Field>;
  userDefinedKeys?: Set<string>;
  editPrivacyFields?: Map<string, PrivacyPolicy>;
}

export class Orchestrator<
  TEnt extends Ent<TViewer>,
  TInput extends Data,
  TViewer extends Viewer,
  TExistingEnt extends TMaybleNullableEnt<TEnt> = MaybeNull<TEnt>,
> {
  private edgeSet?: Set<string>;
  private edges?: EdgeMap<TViewer>;
  private fieldEdges?: WeakSet<edgeInputData<TViewer>>;
  private fieldEdgeInputs?: Map<
    string,
    {
      edgeType: string;
      nodeType: string;
      ids: readonly (ID | Builder<Ent, any>)[] | undefined;
      existingIDs: readonly ID[];
    }
  >;
  private conditionalEdges?: EdgeMap<TViewer>;
  private validatedFields: Data | null = null;
  private jsonColumns?: Map<string, JSONStorage>;
  private logValues: Data | null;
  private changesets: Changeset[] = [];
  private dependencies: Map<ID, Builder<TEnt>> = new Map();
  private fieldsToResolve: string[] = [];
  private readonly read = readVersion();
  private prepared = false;
  private mainOp: DataOperation<TEnt, TViewer> | null;
  viewer: Viewer;
  private defaultFieldsByFieldName: Data = {};
  private defaultFieldsByTSName: Data = {};
  // we can transform from one update to another so we wanna differentiate
  // btw the beginning op and the transformed one we end up using
  private actualOperation: WriteOperation;
  // same with existingEnt. can transform so we wanna know what we started with and now where we are.
  private existingEnt: TExistingEnt;
  private disableTransformations: boolean;
  private onConflict: CreateRowOptions["onConflict"] | undefined;
  private memoizedGetFields: () => Promise<fieldsInfo>;

  constructor(
    private options: OrchestratorOptions<TEnt, TInput, TViewer, TExistingEnt>,
  ) {
    this.viewer = options.viewer;
    this.actualOperation = this.options.operation;
    this.existingEnt = this.options.builder.existingEnt;
    this.memoizedGetFields = memoizeNoArgs(this.getFieldsInfo.bind(this));
  }

  // don't type this because we don't care
  __getOptions(): OrchestratorOptions<any, any, any, any> {
    return this.options;
  }

  private addEdge(edge: edgeInputData<TViewer>, op: WriteOperation) {
    this.edgeSet ??= new Set();
    this.edgeSet.add(edge.edgeType);

    const key =
      edge.options?.conditional && this.onConflict
        ? "conditionalEdges"
        : "edges";
    this[key] ??= new Map();
    const queue = this[key];
    const operations: OperationMap<TViewer> =
      queue.get(edge.edgeType) ?? new Map();
    const targets: IDMap<TViewer> = operations.get(op) ?? new Map();
    const id = edge.isBuilder(edge.id) ? edge.id.placeholderID : edge.id;
    targets.set(id, edge);
    operations.set(op, targets);
    queue.set(edge.edgeType, operations);
  }

  setDisableTransformations(val: boolean) {
    this.disableTransformations = val;
  }

  setOnConflictOptions(onConflict: CreateRowOptions["onConflict"]) {
    if (onConflict?.onConflictConstraint && !onConflict.updateCols) {
      throw new Error(`cannot set onConflictConstraint without updateCols`);
    }
    this.onConflict = onConflict;
    // Generated actions choose upsert at save time. Until then, a plain save
    // must still treat repeated inputs for the same edge as replacements.
    if (!onConflict || !this.edges) {
      return;
    }
    for (const operations of this.edges.values()) {
      for (const [op, targets] of operations) {
        for (const [id, edge] of targets) {
          if (edge.options?.conditional) {
            targets.delete(id);
            this.addEdge(edge, op);
          }
        }
      }
    }
  }

  addInboundEdge<T2 extends Ent>(
    id1: ID | Builder<T2, any>,
    edgeType: string,
    nodeType: string,
    options?: AssocEdgeInputOptions,
  ) {
    this.addEdge(
      new edgeInputData({
        id: id1,
        edgeType,
        nodeType,
        options,
        direction: edgeDirection.inboundEdge,
      }),
      WriteOperation.Insert,
    );
  }

  // Update inverse edges for generated fields while preserving explicit edge
  // operations. This method is internal. For edits and deletions, use stored IDs.
  // If `stored` omits `existingIDs`, reuse the IDs captured before synchronous
  // default updates.
  __setFieldEdges<T2 extends Ent>(
    fieldName: string,
    ids: readonly (ID | Builder<T2, any>)[] | undefined,
    edgeType: string,
    nodeType: string,
    stored: { existingIDs?: readonly ID[] },
  ) {
    // Existing builders and literal IDs can refer to the same database row.
    // Use placeholder IDs as queue keys so unsaved builders remain dependencies.
    const endpointID = (id: ID | Builder<Ent, any>): ID =>
      isBuilder(id) ? (id.existingEnt?.id ?? id.placeholderID) : id;
    this.fieldEdgeInputs ??= new Map();
    this.fieldEdgeInputs.set(fieldName, {
      edgeType,
      nodeType,
      ids,
      existingIDs:
        stored.existingIDs ??
        this.fieldEdgeInputs.get(fieldName)?.existingIDs ??
        [],
    });
    // Recompute the union of all fields for this edge type. Only membership
    // in the generated queue matters when distinguishing manual operations.
    type Endpoint = ID | Builder<Ent, any>;
    const inserts = new Map<ID, Endpoint>();
    const removals = new Map<ID, Endpoint>();
    const retained = new Set<ID>();
    const contribute = (map: Map<ID, Endpoint>, id: Endpoint) => {
      const key = isBuilder(id) ? id.placeholderID : id;
      if (!map.has(key)) {
        map.set(key, id);
      }
    };
    for (const field of this.fieldEdgeInputs.values()) {
      if (field.edgeType !== edgeType) {
        continue;
      }
      const existing =
        this.actualOperation === WriteOperation.Insert ? [] : field.existingIDs;
      const current =
        this.actualOperation === WriteOperation.Delete ? [] : field.ids;
      for (const id of current ?? existing) {
        retained.add(endpointID(id));
      }
      if (current !== undefined) {
        for (const id of current) {
          contribute(inserts, id);
        }
        for (const id of existing) {
          contribute(removals, id);
        }
      }
    }
    const manualEndpoints = (op: WriteOperation) => {
      const queued = this.edges?.get(edgeType)?.get(op);
      let endpoints: Set<ID> | undefined;
      queued?.forEach((edge) => {
        if (!this.fieldEdges?.has(edge)) {
          endpoints ??= new Set();
          endpoints.add(endpointID(edge.id));
        }
      });
      return endpoints;
    };
    const manualInserts = manualEndpoints(WriteOperation.Insert);
    const manualRemovals = manualEndpoints(WriteOperation.Delete);
    for (const id of removals.keys()) {
      if (retained.has(id) || manualInserts?.has(id)) {
        removals.delete(id);
      }
    }
    for (const [key, contribution] of inserts) {
      const id = endpointID(contribution);
      if (manualInserts?.has(id) || manualRemovals?.has(id)) {
        inserts.delete(key);
      }
    }
    for (const [op, desired] of [
      [WriteOperation.Insert, inserts],
      [WriteOperation.Delete, removals],
    ] as const) {
      const queued = this.edges?.get(edgeType)?.get(op);
      queued?.forEach((edge, id) => {
        if (this.fieldEdges?.has(edge) && !desired.has(id)) {
          queued.delete(id);
        }
      });
      for (const [key, contribution] of desired) {
        if (this.edges?.get(edgeType)?.get(op)?.has(key)) {
          continue;
        }
        const edge = new edgeInputData<TViewer>({
          id: contribution,
          edgeType,
          nodeType,
          direction: edgeDirection.inboundEdge,
        });
        this.fieldEdges ??= new WeakSet();
        this.fieldEdges.add(edge);
        this.addEdge(edge, op);
      }
    }
  }

  addOutboundEdge<T2 extends Ent>(
    id2: ID | Builder<T2, any>,
    edgeType: string,
    nodeType: string,
    options?: AssocEdgeInputOptions,
  ) {
    this.addEdge(
      new edgeInputData({
        id: id2,
        edgeType,
        nodeType,
        options,
        direction: edgeDirection.outboundEdge,
      }),
      WriteOperation.Insert,
    );
  }

  removeInboundEdge(id1: ID, edgeType: string, options?: AssocEdgeOptions) {
    this.addEdge(
      new edgeInputData({
        id: id1,
        edgeType,
        direction: edgeDirection.inboundEdge,
        options,
      }),
      WriteOperation.Delete,
    );
  }

  removeOutboundEdge(id2: ID, edgeType: string, options?: AssocEdgeOptions) {
    this.addEdge(
      new edgeInputData({
        id: id2,
        edgeType,
        direction: edgeDirection.outboundEdge,
        options,
      }),
      WriteOperation.Delete,
    );
  }

  // this doesn't take a direction as that's an implementation detail
  // it doesn't make any sense to use the same edgeType for inbound and outbound edges
  // so no need for that
  getInputEdges(
    edgeType: string,
    op: WriteOperation,
  ): EdgeInputData<TViewer>[] {
    // Triggers and validators see both queues in execution order.
    const inputs: EdgeInputData<TViewer>[] = [];
    for (const queue of [this.edges, this.conditionalEdges]) {
      const targets = queue?.get(edgeType)?.get(op);
      targets?.forEach((edge) => inputs.push(edge));
    }
    return inputs;
  }

  clearInputEdges(edgeType: string, op: WriteOperation, id?: ID) {
    for (const queue of [this.edges, this.conditionalEdges]) {
      const targets = queue?.get(edgeType)?.get(op);
      if (id === undefined) {
        targets?.clear();
      } else {
        targets?.delete(id);
      }
    }
  }

  private buildMainOp(
    conditionalBuilder?: Builder<TEnt, TViewer>,
  ): DataOperation<TEnt, TViewer> {
    const loaderOptions = this.options.loaderOptions.loaderFactory.options;
    // this assumes we have validated fields
    switch (this.actualOperation) {
      case WriteOperation.Delete:
        return new DeleteNodeOperation(
          this.existingEnt!.id,
          this.options.builder,
          {
            tableName: this.options.tableName,
          },
          {
            key: this.options.key,
            fieldExtensions: loaderOptions?.fieldExtensions,
          },
        );
      default:
        if (this.actualOperation === WriteOperation.Edit && !this.existingEnt) {
          throw new Error(
            `existing ent required with operation ${this.actualOperation}`,
          );
        }
        if (
          this.options.expressions &&
          this.actualOperation !== WriteOperation.Edit
        ) {
          throw new Error(
            `expressions are only supported in edit operations for now`,
          );
        }
        const opts: EditNodeOptions<TEnt, TViewer> = {
          fields: this.validatedFields!,
          jsonColumns: this.jsonColumns,
          tableName: this.options.tableName,
          fieldsToResolve: this.fieldsToResolve,
          key: this.options.key,
          loadEntOptions: this.options.loaderOptions,
          whereClause: keyEq(
            loaderOptions,
            this.options.key,
            this.existingEnt?.id,
          ),
          expressions: this.options.expressions,
          onConflict: this.onConflict,
          builder: this.options.builder,
        };
        if (this.logValues) {
          opts.fieldsToLog = this.logValues;
        }
        this.mainOp = new EditNodeOperation(opts, this.existingEnt);
        if (conditionalBuilder) {
          this.mainOp = new ConditionalNodeOperation(
            this.mainOp,
            conditionalBuilder,
          );
        }
        return this.mainOp;
    }
  }

  // edgeType e.g. EdgeType.OrganizationToArchivedMembers
  // add | remove
  // operation e.g. WriteOperation.Insert or WriteOperation.Delete
  // and then what's the format to return and how do we deal with placeholders?
  // { id: ID | Builder<Ent>}
  // or we push the resolving to the end and return the raw data?
  // seems like the best approach...
  // so if you pass a builder, you get it back
  // and can pass it to the other e.g. removeEdge
  //
  private getEdgeOperation(
    edgeType: string,
    op: WriteOperation,
    edge: internalEdgeInputData<any, TViewer>,
  ): EdgeOperation<TViewer> {
    if (op === WriteOperation.Insert) {
      if (!edge.nodeType) {
        throw new Error(`no nodeType for edge when adding outboundEdge`);
      }
      if (edge.direction === edgeDirection.outboundEdge) {
        return EdgeOperation.outboundEdge(
          this.options.builder,
          edgeType,
          edge.id,
          edge.nodeType,
          edge.options,
        );
      } else {
        return EdgeOperation.inboundEdge(
          this.options.builder,
          edgeType,
          edge.id,
          edge.nodeType,
          edge.options,
        );
      }
    } else if (op === WriteOperation.Delete) {
      if (this.isBuilder(edge.id)) {
        throw new Error("removeEdge APIs don't take a builder as an argument");
      }
      let id2 = edge.id as ID;

      if (edge.direction === edgeDirection.outboundEdge) {
        return EdgeOperation.removeOutboundEdge(
          this.options.builder,
          edgeType,
          id2,
          edge.options,
        );
      } else {
        return EdgeOperation.removeInboundEdge(
          this.options.builder,
          edgeType,
          id2,
          edge.options,
        );
      }
    }
    throw new Error(
      "could not find an edge operation from the given parameters",
    );
  }

  private async buildEdgeOps(
    types: Set<string>,
    ops: DataOperation<any, TViewer>[],
    conditionalBuilder: Builder<TEnt, TViewer>,
    conditionalOverride: boolean,
  ): Promise<void> {
    const edgeDatas = await loadEdgeDatas(...types);
    const edges: [EdgeMap<TViewer> | undefined, boolean][] = [
      [this.edges, false],
      [this.conditionalEdges, !!this.onConflict],
    ];
    for (const edgeInfo of edges) {
      const [edges, conditionalEdge] = edgeInfo;
      if (!edges) {
        continue;
      }
      const conditional = conditionalOverride || conditionalEdge;
      for (const [edgeType, m] of edges) {
        for (const [op, m2] of m) {
          for (const edge of m2.values()) {
            let edgeOp = this.getEdgeOperation(edgeType, op, edge);
            if (conditional) {
              ops.push(new ConditionalOperation(edgeOp, conditionalBuilder));
            } else {
              ops.push(edgeOp);
            }
            const edgeData = edgeDatas.get(edgeType);
            if (!edgeData) {
              throw new Error(`could not load edge data for '${edgeType}'`);
            }
            // similar logic in EntChangeset.changesetFromEdgeOp
            // doesn't support conditional edges

            if (edgeData.symmetricEdge) {
              let symmetric: DataOperation<any, TViewer> =
                edgeOp.symmetricEdge();
              if (conditional) {
                symmetric = new ConditionalOperation(
                  symmetric,
                  conditionalBuilder,
                );
              }
              ops.push(symmetric);
            }

            if (edgeData.inverseEdgeType) {
              let inverse: DataOperation<any, TViewer> =
                edgeOp.inverseEdge(edgeData);
              if (conditional) {
                inverse = new ConditionalOperation(inverse, conditionalBuilder);
              }
              ops.push(inverse);
            }
          }
        }
      }
    }
  }

  private throwError(): PrivacyError {
    const action = this.options.action;
    let privacyPolicy = action?.getPrivacyPolicy();
    if (!privacyPolicy || !action) {
      throw new Error(`shouldn't get here if no privacyPolicy for action`);
    }

    if (this.actualOperation === WriteOperation.Insert) {
      return new EntCannotCreateEntError(privacyPolicy, action);
    } else if (this.actualOperation === WriteOperation.Edit) {
      return new EntCannotEditEntError(
        privacyPolicy,
        action,
        this.existingEnt!,
      );
    }
    return new EntCannotDeleteEntError(
      privacyPolicy,
      action,
      this.existingEnt!,
    );
  }

  private async getRowForPrivacyPolicyImpl(
    schemaFields: Map<string, Field>,
    editedData: Data,
  ): Promise<Data> {
    // need to format fields if possible because ent constructors expect data that's
    // in the format that's coming from the db
    // required for object fields...

    const formatted = { ...editedData };
    for (const [fieldName, field] of schemaFields) {
      if (!field.format) {
        continue;
      }

      let dbKey = this.getStorageKey(fieldName);
      let val = formatted[dbKey];
      if (!val) {
        continue;
      }

      if (field.valid) {
        let valid = field.valid(val);
        if (isPromise(valid)) {
          valid = await valid;
        }
        // if not valid, don't format and don't pass to ent?
        // or just early throw here
        if (!valid) {
          continue;
          // throw new Error(`invalid field ${fieldName} with value ${val}`);
        }
      }

      // nested so it's not JSON stringified or anything like that
      val = field.format(formatted[dbKey], true);
      if (isPromise(val)) {
        val = await val;
      }

      formatted[dbKey] = val;
    }
    return formatted;
  }

  private async getEntForPrivacyPolicyImpl(
    schemaFields: Map<string, Field>,
    editedData: Data,
    viewerToUse: TViewer,
    rowToUse?: Data,
  ): Promise<TEnt> {
    if (this.actualOperation !== WriteOperation.Insert) {
      return this.existingEnt!;
    }

    if (!rowToUse) {
      rowToUse = await this.getRowForPrivacyPolicyImpl(
        schemaFields,
        editedData,
      );
    }

    // we create an unsafe ent to be used for privacy policies
    const ent = new this.options.builder.ent(
      viewerToUse,
      rowToUse,
      "createPrivacy",
    );
    this.read?.fresh.add(ent);
    return ent;
  }

  private getSQLStatementOperation(): SQLStatementOperation {
    switch (this.actualOperation) {
      case WriteOperation.Edit:
        return SQLStatementOperation.Update;
      case WriteOperation.Insert:
        return SQLStatementOperation.Insert;
      case WriteOperation.Delete:
        return SQLStatementOperation.Delete;
    }
  }

  private getWriteOpForSQLStamentOp(op: SQLStatementOperation): WriteOperation {
    switch (op) {
      case SQLStatementOperation.Update:
        return WriteOperation.Edit;
      case SQLStatementOperation.Insert:
        return WriteOperation.Insert;
      case SQLStatementOperation.Update:
        return WriteOperation.Delete;
      default:
        throw new Error("invalid path");
    }
  }

  // if you're doing custom privacy within an action and want to
  // get either the unsafe ent or the existing ent that's being edited
  async getPossibleUnsafeEntForPrivacy(): Promise<PrivacyEnt<TEnt>> {
    if (this.actualOperation !== WriteOperation.Insert) {
      return this.existingEnt!;
    }
    const { schemaFields, editedData } = await this.memoizedGetFields();
    return this.getEntForPrivacyPolicyImpl(
      schemaFields,
      editedData,
      this.options.viewer,
    );
  }

  /**
   * This gets the fields that were explicitly set plus any default or transformed values
   * mainly exists to get default fields e.g. default id to be used in triggers
   * NOTE: this API may change in the future
   * doesn't work to get ids for autoincrement keys
   * PS contrasted with getValidatedFields() which returns the format that would be written to the db
   * i.e. includes lists which have been converted to JSON strings, etc
   */
  async getEditedData() {
    const { editedData } = await this.memoizedGetFields();
    return editedData;
  }

  /**
   * @returns validated and formatted fields that would be written to the db
   * throws an error if called before valid() or validX() has been called
   */
  getValidatedFields() {
    if (this.validatedFields === null) {
      throw new Error(
        `trying to call getValidatedFields before validating fields`,
      );
    }
    return this.validatedFields;
  }

  // Note: this is memoized. call memoizedGetFields instead
  private async getFieldsInfo(): Promise<fieldsInfo> {
    const action = this.options.action;
    const builder = this.options.builder;

    // future optimization: can get schemaFields to memoize based on different values
    const schemaFields = getFields(this.options.schema);

    // also future optimization, no need to go through the list of fields multiple times
    let editPrivacyFields: Map<string, PrivacyPolicy> | undefined;
    switch (this.actualOperation) {
      case WriteOperation.Edit:
        editPrivacyFields = getFieldsWithEditPrivacy(
          this.options.schema,
          this.options.fieldInfo,
        );
        break;

      case WriteOperation.Insert:
        editPrivacyFields = getFieldsForCreateAction(
          this.options.schema,
          this.options.fieldInfo,
        );
        break;
    }

    const editedFields = await this.options.editedFields();

    // Only field policies distinguish explicit input from defaults.
    const userDefinedKeys = editPrivacyFields?.size
      ? new Set<string>()
      : undefined;
    const editedData = await this.getFieldsWithDefaultValues(
      builder,
      schemaFields,
      editedFields,
      userDefinedKeys,
      action,
    );
    return { editedData, schemaFields, userDefinedKeys, editPrivacyFields };
  }

  private prepare<T>(work: () => Promise<T>, probe = false): Promise<T> {
    assertReader(this.read);
    const state = getTransactionState();
    if (!state) {
      return work();
    }
    if (this.prepared) {
      throw state.fail(
        new Error("create a new action after preparing or validating it"),
      );
    }
    this.prepared = true;
    return state.prepare(this.options.builder.placeholderID, work, probe);
  }

  private async validate(): Promise<Error[]> {
    if (preparingAction()) {
      return this.validateImpl();
    }
    return this.prepare(() => this.validateImpl(), true);
  }

  private async validateImpl(): Promise<Error[]> {
    const required = this.options.action?.requiresTransactionScope?.();
    const state = getTransactionState();
    if ((required || this.options.action?.validateBeforeCommit) && !state) {
      throw new Error("action requires withTransactionScope");
    }
    if (
      required === "serializable" &&
      state?.scope.isolationLevel !== required
    ) {
      throw new Error("action requires a serializable transaction scope");
    }
    if (this.existingEnt) {
      assertFresh(this.existingEnt);
    }
    // existing ent required for edit or delete operations
    switch (this.actualOperation) {
      case WriteOperation.Delete:
      case WriteOperation.Edit:
        if (!this.existingEnt) {
          throw new Error(
            `existing ent required with operation ${this.actualOperation}`,
          );
        }
    }

    const { schemaFields, editedData, userDefinedKeys, editPrivacyFields } =
      await this.memoizedGetFields();
    const action = this.options.action;
    const builder = this.options.builder;

    // this runs in following phases:
    // * set default fields and pass to builder so the value can be checked by triggers/observers/validators
    // * privacy policy (use unsafe ent if we have it)
    // * triggers
    // * validators
    let privacyPolicy = action?.getPrivacyPolicy();

    const errors: Error[] = [];

    if (privacyPolicy) {
      const ent = await this.getEntForPrivacyPolicyImpl(
        schemaFields,
        editedData,
        this.options.viewer,
      );

      try {
        await applyPrivacyPolicyX(this.options.viewer, privacyPolicy, ent, () =>
          this.throwError(),
        );
      } catch (err) {
        errors.push(err);
      }
    }

    // we have edit privacy fields, so we need to apply privacy policy on those
    if (editPrivacyFields && userDefinedKeys) {
      const promises: Promise<void>[] = [];
      // get row based on edited data
      const row = await this.getRowForPrivacyPolicyImpl(
        schemaFields,
        editedData,
      );
      // get viewer for ent load based on formatted row
      const viewer = await this.viewerForEntLoad(row);

      const ent = await this.getEntForPrivacyPolicyImpl(
        schemaFields,
        editedData,
        viewer,
        row,
      );

      for (const [k, policy] of editPrivacyFields) {
        if (editedData[k] === undefined || !userDefinedKeys.has(k)) {
          continue;
        }
        promises.push(
          (async () => {
            const r = await applyPrivacyPolicy(viewer, policy, ent);
            if (!r) {
              errors.push(
                new EntCannotEditEntFieldError(policy, viewer, k, ent!),
              );
            }
          })(),
        );
      }
      await Promise.all(promises);
    }

    // privacy or field errors should return first so it's less confusing
    if (errors.length) {
      return errors;
    }

    // have to run triggers which update fields first before field and other validators
    // so running this first to build things up
    if (action?.getTriggers) {
      await this.triggers(action!, builder, action.getTriggers());
    }

    let validators: Validator<TEnt, Builder<TEnt, TViewer>, TViewer, TInput>[] =
      [];
    if (action?.getValidators) {
      validators = action.getValidators();
    }

    // not ideal we're calling this twice. fix...
    // needed for now. may need to rewrite some of this?
    const editedFields2 = await this.options.editedFields();
    const [errs2, errs3] = await Promise.all([
      this.formatAndValidateFields(schemaFields, editedFields2),
      this.validators(validators, action!, builder),
    ]);
    errors.push(...errs2);
    errors.push(...errs3);
    return errors;
  }

  private async triggers(
    action: Action<TEnt, Builder<TEnt, TViewer>, TViewer, TInput>,
    builder: Builder<TEnt, TViewer>,
    triggers: Array<
      | Trigger<TEnt, Builder<TEnt, TViewer>>
      | Array<Trigger<TEnt, Builder<TEnt, TViewer>>>
    >,
  ): Promise<void> {
    const groups: Trigger<TEnt, Builder<TEnt, TViewer>>[][] = [];
    let group: Trigger<TEnt, Builder<TEnt, TViewer>>[] = [];
    for (const trigger of triggers) {
      if (Array.isArray(trigger)) {
        if (group.length) {
          groups.push(group);
          group = [];
        }
        groups.push(trigger);
      } else {
        group.push(trigger);
      }
    }
    if (group.length) {
      groups.push(group);
    }

    for (const triggers of groups) {
      await Promise.all(
        triggers.map(async (trigger) => {
          let ret = await trigger.changeset(builder, action.getInput());
          if (Array.isArray(ret)) {
            ret = await Promise.all(ret);
          }

          if (Array.isArray(ret)) {
            for (const v of ret) {
              if (typeof v === "object") {
                this.changesets.push(v);
              }
            }
          } else if (ret) {
            this.changesets.push(ret);
          }
        }),
      );
    }
  }

  private async validators(
    validators: Validator<TEnt, Builder<TEnt, TViewer>, TViewer, TInput>[],
    action: Action<TEnt, Builder<TEnt, TViewer>, TViewer, TInput>,
    builder: Builder<TEnt, TViewer>,
  ): Promise<Error[]> {
    const errors: Error[] = [];
    await Promise.all(
      validators.map(async (v) => {
        try {
          const r = await v.validate(builder, action.getInput());
          if (r instanceof Error) {
            errors.push(r);
          }
        } catch (err) {
          errors.push(err as Error);
        }
      }),
    );
    return errors;
  }

  private isBuilder(val: Builder<TEnt> | any): val is Builder<TEnt> {
    return (val as Builder<TEnt>).placeholderID !== undefined;
  }

  private getInputKey(k: string) {
    return this.options.fieldInfo[k].inputKey;
  }

  private getStorageKey(k: string) {
    return this.options.fieldInfo[k].dbCol;
  }

  private async getFieldsWithDefaultValues(
    builder: Builder<TEnt, TViewer>,
    schemaFields: Map<string, Field>,
    editedFields: Map<string, any>,
    userDefinedKeys: Set<string> | undefined,
    action?: Action<TEnt, Builder<TEnt, TViewer>, TViewer, TInput> | undefined,
  ): Promise<Data> {
    let data: Data = {};
    let defaultData: Data = {};
    const defaultKeys = new Set<string>();
    let transformedFields: Set<string> | undefined;

    let input: Data = action?.getInput() || {};

    let updateInput = false;

    // transformations
    // if action transformations. always do it
    // if disable transformations set, don't do schema transform and just do the right thing
    // else apply schema tranformation if it exists
    let transformed: TransformedUpdateOperation<TEnt, TViewer> | null = null;
    const initialOperation = this.actualOperation;
    const initialEnt = this.existingEnt;

    const sqlOp = this.getSQLStatementOperation();
    // why is transform write technically different from upsert?
    // it's create -> update just at the db level...
    if (action?.transformWrite) {
      transformed = await action.transformWrite({
        builder,
        input,
        op: sqlOp,
        data: editedFields,
      });
    } else if (!this.disableTransformations) {
      transformed = getTransformedUpdateOp<TEnt, TViewer>(this.options.schema, {
        builder,
        input,
        op: sqlOp,
        data: editedFields,
      });
    }
    if (transformed) {
      if (sqlOp === SQLStatementOperation.Insert && sqlOp !== transformed.op) {
        if (!transformed.existingEnt) {
          throw new Error(
            `cannot transform an insert operation without providing an existing ent`,
          );
        }
      }
      if (transformed.data) {
        updateInput = true;
        for (const [k, field] of schemaFields) {
          const inputKey = this.getInputKey(k);
          const storageKey = this.getStorageKey(k);
          let inputVal = transformed.data[inputKey];
          if (inputVal === undefined) {
            inputVal = transformed.data[storageKey];
          }
          if (inputVal === undefined) {
            continue;
          }
          let dbVal = inputVal;
          if (field.format) {
            dbVal = field.format(inputVal, true);
          }
          data[this.getStorageKey(k)] = dbVal;
          if (!field.immutable) {
            transformedFields ??= new Set();
            transformedFields.add(k);
            this.defaultFieldsByTSName[this.getInputKey(k)] = inputVal;
          }
          // hmm do we need this?
          // TODO how to do this for local tests?
          // this.defaultFieldsByFieldName[k] = val;
        }
      }
      if (transformed.changeset) {
        const changeset = await transformed.changeset();
        this.changesets.push(changeset);
      }
      this.actualOperation = this.getWriteOpForSQLStamentOp(transformed.op);
      if (transformed.existingEnt) {
        assertFresh(transformed.existingEnt);
        // @ts-ignore
        this.existingEnt = transformed.existingEnt;
        // modify existing ent in builder. it's readonly in generated ents but doesn't apply here
        builder.existingEnt = transformed.existingEnt;
      }
    }
    if (
      this.fieldEdgeInputs &&
      (initialOperation !== this.actualOperation ||
        initialEnt !== this.existingEnt)
    ) {
      // Refresh inverse edges for the transformed operation and row before
      // applying defaults or running triggers.
      editedFields = await this.options.editedFields();
    }
    // transforming before doing default fields so that we don't create a new id
    // and anything that depends on the type of operations knows what it is

    for (const [fieldName, field] of schemaFields) {
      let value = editedFields.get(fieldName);
      let defaultValue: any = undefined;
      let dbKey = this.getStorageKey(fieldName);

      let updateOnlyIfOther = field.onlyUpdateIfOtherFieldsBeingSet_BETA;

      if (value !== undefined) {
        userDefinedKeys?.add(dbKey);
      }

      if (value === undefined && !transformedFields?.has(fieldName)) {
        if (this.actualOperation === WriteOperation.Insert) {
          if (field.defaultToViewerOnCreate && field.defaultValueOnCreate) {
            throw new Error(
              `cannot set both defaultToViewerOnCreate and defaultValueOnCreate`,
            );
          }
          if (field.defaultToViewerOnCreate) {
            defaultValue = builder.viewer.viewerID;
          }
          if (field.defaultValueOnCreate) {
            defaultValue = field.defaultValueOnCreate(builder, input);
            if (defaultValue === undefined) {
              throw new Error(
                `defaultValueOnCreate() returned undefined for field ${fieldName}`,
              );
            }
            if (isPromise(defaultValue)) {
              defaultValue = await defaultValue;
            }
          }
        }

        if (
          field.defaultValueOnEdit &&
          this.actualOperation === WriteOperation.Edit
        ) {
          defaultValue = field.defaultValueOnEdit(builder, input);
          if (isPromise(defaultValue)) {
            defaultValue = await defaultValue;
          }
        }
      }

      if (value !== undefined) {
        data[dbKey] = value;
      }

      if (defaultValue !== undefined) {
        updateInput = true;

        if (updateOnlyIfOther) {
          defaultData[dbKey] = defaultValue;
        } else {
          data[dbKey] = defaultValue;
        }

        this.defaultFieldsByFieldName[fieldName] = defaultValue;
        this.defaultFieldsByTSName[this.getInputKey(fieldName)] = defaultValue;
        if (field.disableUserEditable || updateOnlyIfOther) {
          defaultKeys.add(this.getInputKey(fieldName));
        }
      }
    }

    // if there's data changing, add data
    if (this.hasData(data)) {
      data = {
        ...data,
        ...defaultData,
      };
      if (updateInput && this.options.updateInput) {
        // this basically fixes #605. just needs to be exposed correctly
        this.options.updateInput(
          this.defaultFieldsByTSName as TInput,
          this.actualOperation,
          defaultKeys,
        );
      }
    }

    return data;
  }

  private hasData(data: Data) {
    for (const _k in data) {
      return true;
    }
    return false;
  }

  private async transformFieldValue(
    fieldName: string,
    field: Field,
    dbKey: string,
    value: any,
  ): Promise<Error | any> {
    // now format and validate...
    if (value === null) {
      if (!field.nullable) {
        return new Error(
          `field ${fieldName} set to null for non-nullable field`,
        );
      }
    } else if (value === undefined) {
      if (
        !field.nullable &&
        // required field can be skipped if server default set
        // not checking defaultValueOnCreate() or defaultValueOnEdit() as that's set above
        // not setting server default as we're depending on the database handling that.
        // server default allowed
        field.serverDefault === undefined &&
        this.actualOperation === WriteOperation.Insert
      ) {
        return new Error(`required field ${fieldName} not set`);
      }
    } else if (this.isBuilder(value)) {
      if (field.valid) {
        let valid = field.valid(value);
        if (isPromise(valid)) {
          valid = await valid;
        }
        if (!valid) {
          return invalidFieldError(fieldName, value);
        }
      }
      // keep track of dependencies to resolve
      this.dependencies.set(value.placeholderID, value);
      // keep track of fields to resolve
      this.fieldsToResolve.push(dbKey);
    } else {
      if (field.valid) {
        let valid = field.valid(value);
        if (isPromise(valid)) {
          valid = await valid;
        }
        if (!valid) {
          return invalidFieldError(fieldName, value);
        }
      }

      if (field.format) {
        value = await field.format(value);
      }
    }
    return value;
  }

  private async formatAndValidateFields(
    schemaFields: Map<string, Field>,
    editedFields: Map<string, any>,
  ): Promise<Error[]> {
    const errors: Error[] = [];
    const op = this.actualOperation;
    if (op === WriteOperation.Delete) {
      return [];
    }

    // build up data to be saved...
    let data = {};
    let logValues = {};

    let needsFullDataChecks: string[] = [];
    for (const [fieldName, field] of schemaFields) {
      let value = editedFields.get(fieldName);

      if (field.validateWithFullData) {
        needsFullDataChecks.push(fieldName);
      }

      if (value === undefined && op === WriteOperation.Insert) {
        // null allowed
        value = this.defaultFieldsByFieldName[fieldName];
      }
      let dbKey = this.getStorageKey(fieldName);

      const storage = jsonStorage(field);
      if (storage) {
        this.jsonColumns ??= new Map();
        this.jsonColumns.set(dbKey, storage);
      }

      let ret = await this.transformFieldValue(fieldName, field, dbKey, value);
      if (ret instanceof Error) {
        errors.push(ret);
      } else {
        value = ret;
      }

      if (value !== undefined) {
        data[dbKey] = value;
        logValues[dbKey] = field.logValue(value);
      }
    }

    for (const fieldName of needsFullDataChecks) {
      const field = schemaFields.get(fieldName)!;
      let value = editedFields.get(fieldName);
      // Deferred defaults are absent from editedFields, but validators must
      // still receive the value that will be saved when this operation writes.
      if (
        value === undefined &&
        (op === WriteOperation.Insert || this.hasData(data))
      ) {
        value = this.defaultFieldsByFieldName[fieldName];
      }

      // @ts-ignore...
      // type hackery because it's hard
      const v = await field.validateWithFullData(value, this.options.builder);
      if (!v) {
        if (value === undefined) {
          errors.push(
            new Error(
              `field ${fieldName} set to undefined when it can't be nullable`,
            ),
          );
        } else {
          errors.push(
            new Error(
              `field ${fieldName} set to null when it can't be nullable`,
            ),
          );
        }
      }
    }

    //  we ignored default values while editing.
    // if we're editing and there's data, add default values
    if (op === WriteOperation.Edit && this.hasData(data)) {
      for (const fieldName in this.defaultFieldsByFieldName) {
        const defaultValue = this.defaultFieldsByFieldName[fieldName];
        let field = schemaFields.get(fieldName)!;

        let dbKey = this.getStorageKey(fieldName);

        // no value, let's just default
        if (data[dbKey] === undefined) {
          const ret = await this.transformFieldValue(
            fieldName,
            field,
            dbKey,
            defaultValue,
          );
          if (ret instanceof Error) {
            errors.push(ret);
          } else {
            data[dbKey] = ret;
            logValues[dbKey] = field.logValue(ret);
          }
        }
      }
    }

    // If a trigger clears an input, the SQL write can still use its computed
    // default. Update inverse edges for defaults included in `data`; apply edit
    // defaults only when the edit has data to save.
    if (this.fieldEdgeInputs) {
      for (const [fieldName, field] of this.fieldEdgeInputs) {
        if (
          field.ids !== undefined ||
          data[this.getStorageKey(fieldName)] === undefined
        ) {
          continue;
        }
        const value = this.defaultFieldsByFieldName[fieldName];
        if (value === undefined) {
          continue;
        }
        this.__setFieldEdges(
          fieldName,
          value === null ? [] : Array.isArray(value) ? value : [value],
          field.edgeType,
          field.nodeType,
          {},
        );
      }
    }
    this.validatedFields = data;
    this.logValues = logValues;
    return errors;
  }

  async valid(): Promise<boolean> {
    const errors = await this.validate();
    if (errors.length) {
      errors.map((err) => log("error", err));
      return false;
    }
    return true;
  }

  async validX(): Promise<void> {
    const errors = await this.validate();
    if (errors.length) {
      // just throw the first one...
      // TODO we should ideally throw all of them
      throw errors[0];
    }
  }

  /**
   * @experimental API that's not guaranteed to remain in the future which returns
   * a list of errors encountered
   * 0 errors indicates valid
   * NOTE that this currently doesn't catch errors returned by validators().
   * If those throws, this still throws and doesn't return them
   */
  async validWithErrors(): Promise<Error[]> {
    return this.validate();
  }

  private async buildPlusChangeset(
    conditionalBuilder: Builder<TEnt, TViewer>,
    conditionalOverride: boolean,
  ): Promise<EntChangeset<TEnt>> {
    return this.prepare(() =>
      this.buildChangeset(conditionalBuilder, conditionalOverride),
    );
  }

  private async buildChangeset(
    conditionalBuilder: Builder<TEnt, TViewer>,
    conditionalOverride: boolean,
  ): Promise<EntChangeset<TEnt>> {
    let ops: DataOperation<any, TViewer>[] = [];
    let processOps = true;
    if (
      this.options.action?.__failPrivacySilently &&
      this.options.action.__failPrivacySilently()
    ) {
      const res = await this.valid();
      if (!res) {
        processOps = false;
        const op = new NoOperation(this.options.builder, this.existingEnt);
        this.mainOp = op;
        ops = [op];

        // we need an op that just returns the existing ent
      }
    } else {
      // validate everything first
      await this.validX();
    }

    if (processOps) {
      ops = [
        this.buildMainOp(conditionalOverride ? conditionalBuilder : undefined),
      ];

      if (this.edgeSet) {
        await this.buildEdgeOps(
          this.edgeSet,
          ops,
          conditionalBuilder,
          conditionalOverride,
        );
      }
    }

    // TODO throw if we try and create a new changeset after previously creating one

    // TODO test actualOperation value
    // observers is fine since they're run after and we have the actualOperation value...

    return new EntChangeset(
      this.options.viewer,
      this.options.builder,
      this.options.builder.placeholderID,
      conditionalOverride,
      ops,
      this.dependencies,
      this.changesets,
      this.options,
    );
  }

  async build(): Promise<EntChangeset<TEnt>> {
    return this.buildPlusChangeset(this.options.builder, false);
  }

  async buildWithOptions_BETA(
    options: ChangesetOptions,
  ): Promise<EntChangeset<TEnt>> {
    // set as dependency so that we do the right order of operations
    this.dependencies.set(
      options.conditionalBuilder.placeholderID,
      options.conditionalBuilder,
    );
    return this.buildPlusChangeset(options.conditionalBuilder, true);
  }

  private async viewerForEntLoad(data: Data) {
    const action = this.options.action;
    if (!action || !action.viewerForEntLoad) {
      return this.options.viewer;
    }
    return action.viewerForEntLoad(data, action.builder.viewer.context);
  }

  async returnedRow(): Promise<Data | null> {
    if (this.mainOp && this.mainOp.returnedRow) {
      const row = this.mainOp.returnedRow();
      // Reload after graph invalidation, including rows returned by skipped
      // edits. Use the write projection even if the row left transformRead.
      // The result still goes through viewer and field privacy below.
      if (
        row &&
        getTransactionState()?.executedBuilders.has(this.options.builder)
      ) {
        const { tableName, key, loaderOptions } = this.options;
        return loadRow({
          tableName,
          fields: loaderOptions.fields.length ? loaderOptions.fields : ["*"],
          clause: keyEq(loaderOptions.loaderFactory.options, key, row[key]),
        });
      }
      return row;
    }
    return null;
  }

  async editedEnt(): Promise<TEnt | null> {
    return runActionExecution(async () => {
      const row = await this.returnedRow();
      if (!row) {
        return null;
      }
      const viewer = await this.viewerForEntLoad(row);
      return applyPrivacyPolicyForRow(viewer, this.options.loaderOptions, row);
    });
  }

  async editedEntX(): Promise<TEnt> {
    return runActionExecution(async () => {
      const row = await this.returnedRow();
      if (!row) {
        throw new Error(`ent was not created`);
      }
      const viewer = await this.viewerForEntLoad(row);
      const ent = await applyPrivacyPolicyForRow(
        viewer,
        this.options.loaderOptions,
        row,
      );

      if (!ent) {
        if (this.actualOperation == WriteOperation.Insert) {
          throw new Error(`was able to create ent but not load it`);
        } else {
          throw new Error(`was able to edit ent but not load it`);
        }
      }
      return ent;
    });
  }
}

function randomNum(): string {
  return Math.random().toString(10).substring(2);
}

// each changeset is required to have a unique placeholderID
// used in executor. if we end up creating multiple changesets from a builder, we need
// different placeholders
// in practice, only applies to Entchangeset::changesetFrom()
export class EntChangeset<
  TEnt extends Ent<TViewer>,
  TViewer extends Viewer = Viewer,
> implements Changeset
{
  private readonly read = readVersion();
  private readonly probe = validationOnly();
  private _executor: Executor | null;
  constructor(
    public viewer: Viewer,
    private builder: Builder<TEnt, TViewer>,
    public readonly placeholderID: ID,
    private conditionalOverride: boolean,
    public operations: DataOperation<any, TViewer>[],
    public dependencies?: Map<ID, Builder<Ent>>,
    public changesets?: Changeset[],
    private options?: OrchestratorOptions<TEnt, Data, TViewer>,
  ) {}

  static changesetFrom<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(builder: Builder<TEnt, TViewer, any>, ops: DataOperation<any, TViewer>[]) {
    return new EntChangeset(
      builder.viewer,
      builder,
      // need unique placeholderID different from the builder. see comment above EntChangeset
      `$ent.idPlaceholderID$ ${randomNum()}-${builder.ent.name}`,
      false,
      ops,
    );
  }

  static changesetFromQueries<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    queries: Array<string | parameterizedQueryOptions>,
  ) {
    return EntChangeset.changesetFrom(builder, [
      new RawQueryOperation(builder, queries),
    ]);
  }

  private static async changesetFromEdgeOp<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    op: EdgeOperation<TViewer>,
    edgeType: string,
  ) {
    const edgeData = await loadEdgeData(edgeType);
    const ops: DataOperation<TEnt, TViewer>[] = [op];
    if (!edgeData) {
      throw new Error(`could not load edge data for '${edgeType}'`);
    }
    // similar logic in Orchestrator.buildEdgeOps
    // doesn't support conditional edges
    if (edgeData.symmetricEdge) {
      ops.push(op.symmetricEdge());
    }
    if (edgeData.inverseEdgeType) {
      ops.push(op.inverseEdge(edgeData));
    }
    return EntChangeset.changesetFrom(builder, ops);
  }

  static async changesetFromOutboundEdge<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    edgeType: string,
    id2: Builder<any, TViewer> | ID,
    nodeType: string,
    options?: AssocEdgeInputOptions,
  ) {
    return EntChangeset.changesetFromEdgeOp(
      builder,
      EdgeOperation.outboundEdge(builder, edgeType, id2, nodeType, options),
      edgeType,
    );
  }

  static async changesetFromInboundEdge<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    edgeType: string,
    id1: Builder<any, TViewer> | ID,
    nodeType: string,
    options?: AssocEdgeInputOptions,
  ) {
    return EntChangeset.changesetFromEdgeOp(
      builder,
      EdgeOperation.inboundEdge(builder, edgeType, id1, nodeType, options),
      edgeType,
    );
  }

  static changesetRemoveFromOutboundEdge<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    edgeType: string,
    id2: ID,
    options?: AssocEdgeInputOptions,
  ) {
    return EntChangeset.changesetFromEdgeOp(
      builder,
      EdgeOperation.removeOutboundEdge(builder, edgeType, id2, options),
      edgeType,
    );
  }

  static changesetRemoveFromInboundEdge<
    TEnt extends Ent<TViewer>,
    TViewer extends Viewer = Viewer,
  >(
    builder: Builder<TEnt, TViewer, any>,
    edgeType: string,
    id1: ID,
    options?: AssocEdgeInputOptions,
  ) {
    return EntChangeset.changesetFromEdgeOp(
      builder,
      EdgeOperation.removeInboundEdge(builder, edgeType, id1, options),
      edgeType,
    );
  }

  executor(): Executor {
    assertReader(this.read);
    if (this.probe) {
      const error = new Error(
        "cannot execute a standalone validation changeset",
      );
      throw getTransactionState()?.fail(error) ?? error;
    }
    try {
      return this.assemble();
    } catch (error) {
      getTransactionState()?.fail(error);
      throw error;
    }
  }

  private assemble(): Executor {
    if (this._executor) {
      return this._executor;
    }

    if (!this.changesets?.length) {
      // if we have dependencies but no changesets, we just need a simple
      // executor and depend on something else in the stack to handle this correctly
      // ComplexExecutor which could be a parent of this should make sure the dependency
      // is resolved beforehand
      return (this._executor = new ListBasedExecutor(
        this.viewer,
        this.placeholderID,
        this.operations,
        this.options,
        {
          conditionalOverride: this.conditionalOverride,
          builder: this.builder,
        },
      ));
    }

    return (this._executor = new ComplexExecutor(
      this.viewer,
      this.placeholderID,
      this.operations,
      this.dependencies || new Map(),
      this.changesets || [],
      this.options,
      {
        conditionalOverride: this.conditionalOverride,
        builder: this.builder,
      },
    ));
  }
}
