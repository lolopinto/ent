export interface QueryExpression {
  clause(idx: number, alias?: string): string;
  values(): any[];
  logValues(): any[];
  instanceKey(): string;
}

// Bind serialized documents as text first. A prepared json/jsonb parameter
// otherwise tells Bun SQL to encode the already formatted string a second time.
export function postgresPlaceholder(
  idx: number,
  value: unknown,
  type?: "json" | "jsonb",
) {
  const param = `$${idx}`;
  if (!type || typeof value !== "string") {
    return param;
  }
  return param + (type === "json" ? "::text::json" : "::text::jsonb");
}
