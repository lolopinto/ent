import type { QueryableDataOptions } from "./base";

export type QueryScope = Pick<
  QueryableDataOptions,
  "tableName" | "alias" | "join"
>;

export interface QueryExpression {
  clause(idx: number, alias?: string, scope?: QueryScope): string;
  values(): any[];
  logValues(): any[];
  instanceKey(): string;
}
