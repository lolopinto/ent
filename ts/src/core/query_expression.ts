import type { CreateRowOptions } from "./base";
import { DBType, type Field } from "../schema/schema";

export type JSONStorage = "json" | "jsonb";

export function jsonStorage(field?: Field): JSONStorage | undefined {
  if (!field || field.type.postgresType) {
    return;
  }
  switch (field.type.dbType) {
    case DBType.JSON:
      return "json";
    case DBType.JSONB:
      return "jsonb";
  }
}

export interface SensitiveValue {
  value(): any;
  logValue(): any;
}

export function isSensitive(val: any): val is SensitiveValue {
  return (
    val !== null &&
    typeof val === "object" &&
    typeof val.logValue === "function" &&
    typeof val.value === "function"
  );
}

export function rawValue(val: any) {
  return isSensitive(val) ? val.value() : val;
}

// JSON.stringify collapses non-finite numbers to null and rejects bigint.
// Tag nested arrays too, so their contents cannot impersonate these tags.
export function arrayKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return ["array", value.map(arrayKey)];
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return ["number", String(value)];
  }
  return typeof value === "bigint" ? ["bigint", String(value)] : value;
}

// Only schema metadata can distinguish a JSON document from a PostgreSQL
// array or ordinary text. Keep the log representation out of the binding.
export class SQLParameter {
  readonly value: any;
  readonly logValue: any;

  constructor(
    input: any,
    private readonly storage?: JSONStorage,
    log?: { value: any },
  ) {
    const raw = rawValue(input);
    // Formatted strings already contain JSON. A raw null denotes SQL NULL.
    const encode = storage && raw !== null && (
      typeof raw === "object" || typeof raw === "boolean" || Number.isFinite(raw)
    );
    this.value = encode ? JSON.stringify(raw) : raw;
    this.logValue = log
      ? log.value
      : isSensitive(input)
        ? input.logValue()
        : raw;
  }

  static forColumn(options: CreateRowOptions, key: string) {
    return new SQLParameter(
      options.fields[key],
      options.jsonColumns?.get(key),
      options.fieldsToLog && { value: options.fieldsToLog[key] },
    );
  }

  postgresPlaceholder(index: number): string {
    const placeholder = `$${index}`;
    // Text first prevents Bun from encoding serialized JSON a second time.
    if (!this.storage || typeof this.value !== "string") {
      return placeholder;
    }
    return (
      placeholder + (this.storage === "json" ? "::text::json" : "::text::jsonb")
    );
  }

  instanceKey(column: unknown, operator: string): string {
    const value = this.value;
    if (this.storage || (value !== null && typeof value === "object")) {
      // Raw objects and serialized text have different driver semantics.
      return JSON.stringify([
        column,
        operator,
        this.storage ?? "raw",
        arrayKey(value),
      ]);
    }
    // Interpolation alone conflates e.g. a numeric 1 with the text "1".
    // Keep the binding type even when both values print the same way.
    return `${column}${operator}${JSON.stringify(arrayKey(value))}`;
  }
}

export interface QueryExpression {
  clause(idx: number, alias?: string): string;
  values(): any[];
  logValues(): any[];
  instanceKey(): string;
}
