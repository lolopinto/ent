import { CustomTodoEdge } from "#src/ent/edge/custom_edge";
import { ObjectToScopedTodosQueryBase } from "#src/ent/internal";

export class ObjectToScopedTodosEdge extends CustomTodoEdge {}

export abstract class ObjectToScopedTodosQuery extends ObjectToScopedTodosQueryBase {}
