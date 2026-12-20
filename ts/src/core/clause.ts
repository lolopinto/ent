import { Data, ID, QueryableDataOptions, SelectDataOptions } from "./base";
import DB, { Dialect } from "./db";
import { buildQuery } from "./query_impl";
import { QueryExpression, QueryScope } from "./query_expression";

// NOTE: we use ? for sqlite dialect even though it supports $1 like postgres so that it'll be easier to support different dialects down the line

export interface Clause<T extends Data = Data, K = keyof T>
  extends QueryExpression {
  columns(): K[];
  // to indicate if a composite clause e.g. combining multiple things
  // one such reason is to be used by other composite clauses to know if to add parens
  // around a clause to ensure order of operations is met
  compositeOp?: string; // e.g. AND, OR etc
}

export interface SensitiveValue {
  value(): any;
  logValue(): any;
}

function isSensitive(val: any): val is SensitiveValue {
  return (
    val !== null &&
    typeof val === "object" &&
    (val as SensitiveValue).logValue !== undefined
  );
}

function rawValue(val: any) {
  if (isSensitive(val)) {
    return val.value();
  }
  return val;
}

function renderCol<T extends Data, K = keyof T>(
  col: K,
  overrideAlias?: string | null,
  alias?: string,
) {
  // null explicitly disables aliasing for this column.
  if (overrideAlias === null) {
    return `${col}`;
  }
  if (overrideAlias) {
    return `${overrideAlias}.${col}`;
  }
  if (alias) {
    return `${alias}.${col}`;
  }
  return col;
}

function identifier(name: string) {
  if (/^"(?:[^"]|"")+"$/.test(name)) {
    return name.slice(1, -1).replace(/""/g, '"');
  }
  return /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(name)
    ? name.toLowerCase()
    : undefined;
}

// Undefined means ordinary SQL. When there is no table context (e.g. a
// standalone clause) the server must infer equality from the actual column.
function extensionEquality(col: unknown, alias?: string, scope?: QueryScope) {
  const columns = DB.getExtensionColumns();
  if (columns === undefined || typeof col !== "string") {
    return undefined;
  }
  const column = identifier(col);
  if (!column || !scope || !columns) {
    return null;
  }
  const relation =
    alias && alias !== (scope.alias ?? scope.tableName)
      ? scope.join?.find((j) => (j.alias ?? j.tableName) === alias)
      : scope;
  const table = relation && identifier(relation.tableName);
  if (!table || (!alias && scope.join?.length)) {
    return null;
  }
  const fields = columns.get(table);
  return fields ? fields.get(column) : null;
}

// record_eq invokes the equality function of each field by type OID, even
// when its operator is outside search_path. The dead CASE arm supplies the
// bind parameter's type. Preserve SQL NULL semantics instead of record_eq's
// null-safe comparison. Table-aware queries use an indexable operator above.
function unboundEquality(col: string, param: string) {
  const typed = `(CASE WHEN false THEN ${col} ELSE ${param} END)`;
  return `(CASE WHEN ${col} IS NOT NULL AND ${typed} IS NOT NULL THEN pg_catalog.record_eq(ROW(${col}), ROW(${param})) END)`;
}

interface simpleClauseOptions<T extends Data, K = keyof T> {
  handleNull?: Clause<T, K>;
  overrideAlias?: string | null;
}

class simpleClause<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(
    protected col: K,
    private value: any,
    private op: string,
    private opts?: simpleClauseOptions<T, K>,
  ) {}

  clause(idx: number, alias?: string, scope?: QueryScope): string {
    const nullClause = this.nullClause();
    if (nullClause) {
      return nullClause.clause(idx, alias);
    }
    if (DB.getDialect() === Dialect.Postgres) {
      const col = String(renderCol(this.col, this.opts?.overrideAlias, alias));
      if (this.op === "=" || this.op === "!=") {
        const eq = extensionEquality(
          this.col,
          this.opts?.overrideAlias === null
            ? undefined
            : (this.opts?.overrideAlias ?? alias),
          scope,
        );
        if (eq !== undefined) {
          const match = eq
            ? `${col} ${eq.operator} $${idx}::${eq.type}`
            : unboundEquality(col, `$${idx}`);
          return this.op === "=" ? match : `NOT (${match})`;
        }
      }
      return `${col} ${this.op} $${idx}`;
    }
    return `${renderCol(this.col, this.opts?.overrideAlias, alias)} ${
      this.op
    } ?`;
  }

  private nullClause() {
    if (!this.opts?.handleNull || this.value !== null) {
      return;
    }
    return this.opts.handleNull;
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    const nullClause = this.nullClause();
    if (nullClause) {
      return nullClause.values();
    }
    if (isSensitive(this.value)) {
      return [this.value.value()];
    }
    return [this.value];
  }

  logValues(): any[] {
    const nullClause = this.nullClause();
    if (nullClause) {
      return nullClause.logValues();
    }
    if (isSensitive(this.value)) {
      return [this.value.logValue()];
    }
    return [this.value];
  }

  instanceKey(): string {
    const nullClause = this.nullClause();
    if (nullClause) {
      return nullClause.instanceKey();
    }
    if (this.opts?.overrideAlias) {
      return `${this.opts.overrideAlias}.${this.col}${this.op}${rawValue(
        this.value,
      )}`;
    }
    return `${this.col}${this.op}${rawValue(this.value)}`;
  }
}

// NB: we're not using alias in this class in clause method
// if we end up with a subclass that does, we need to handle it
class queryClause<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(
    protected dependentQueryOptions: QueryableDataOptions, // private value: any, // private op: string, // private handleNull?: Clause<T, K>,
    private prefix: string,
  ) {}

  clause(idx: number, alias?: string): string {
    const q = buildQuery(this.dependentQueryOptions, idx);

    return `${this.prefix} (${q})`;
  }

  columns(): K[] {
    // @ts-ignore
    return this.dependentQueryOptions.clause.columns();
  }

  values(): any[] {
    return this.dependentQueryOptions.clause.values();
  }

  logValues(): any[] {
    return this.dependentQueryOptions.clause.logValues();
  }

  instanceKey(): string {
    return `${this.prefix.toLowerCase()}:${
      this.dependentQueryOptions.tableName
    }:${this.dependentQueryOptions.clause.instanceKey()}`;
  }
}

class existsQueryClause<T extends Data, K = keyof T> extends queryClause<T, K> {
  constructor(protected dependentQueryOptions: QueryableDataOptions) {
    super(dependentQueryOptions, "EXISTS");
  }
}

class isNullClause<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(
    protected col: K,
    protected overrideAlias?: string | null,
  ) {}

  clause(_idx: number, alias?: string): string {
    return `${renderCol(this.col, this.overrideAlias, alias)} IS NULL`;
  }

  columns(): K[] {
    return [];
  }

  values(): any[] {
    return [];
  }

  logValues(): any[] {
    return [];
  }

  instanceKey(): string {
    return `${this.col}${this.overrideAlias ?? ""} IS NULL`;
  }
}

class isNotNullClause<T extends Data, K = keyof T> extends isNullClause<T, K> {
  clause(idx: number, alias?: string): string {
    return `${renderCol(this.col, this.overrideAlias, alias)} IS NOT NULL`;
  }

  instanceKey(): string {
    return `${this.col}${this.overrideAlias ?? ""} IS NOT NULL`;
  }
}

class simpleExpression<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(protected expression: string) {}

  clause(idx: number, alias?: string): string {
    return this.expression;
  }

  columns(): K[] {
    return [];
  }

  values(): any[] {
    return [];
  }

  logValues(): any[] {
    return [];
  }

  instanceKey(): string {
    return `${this.expression}`;
  }
}

class parameterizedExpression implements QueryExpression {
  constructor(
    private key: string,
    private expression: (idx: number, alias?: string) => string,
    private params: any[],
    private logParams?: any[],
  ) {}

  clause(idx: number, alias?: string): string {
    return this.expression(idx, alias);
  }

  values(): any[] {
    return this.params.map((value) => rawValue(value));
  }

  logValues(): any[] {
    if (this.logParams) {
      return this.logParams;
    }
    return this.params.map((value) => {
      if (isSensitive(value)) {
        return value.logValue();
      }
      return value;
    });
  }

  instanceKey(): string {
    return this.key;
  }
}

class arraySimpleClause<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(
    protected col: K,
    private value: any,
    private op: string,
    private overrideAlias?: string | null,
  ) {}

  clause(idx: number, alias?: string): string {
    if (DB.getDialect() === Dialect.Postgres) {
      return `$${idx} ${this.op} ANY(${renderCol(
        this.col,
        this.overrideAlias,
        alias,
      )})`;
    }
    return `${renderCol(this.col, alias)} ${this.op} ?`;
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    if (isSensitive(this.value)) {
      return [this.value.value()];
    }
    return [this.value];
  }

  logValues(): any[] {
    if (isSensitive(this.value)) {
      return [this.value.logValue()];
    }
    return [this.value];
  }

  instanceKey(): string {
    return `${this.col}${this.overrideAlias ?? ""}${this.op}${rawValue(
      this.value,
    )}`;
  }
}

interface postgresArrayOperatorOptions {
  not?: boolean;
  overrideAlias?: string | null;
}

class postgresArrayOperator<T extends Data, K = keyof T>
  implements Clause<T, K>
{
  constructor(
    protected col: K,
    protected value: any,
    private op: string,
    private opts?: postgresArrayOperatorOptions,
  ) {}

  clause(idx: number, alias?: string): string {
    if (DB.getDialect() === Dialect.Postgres) {
      if (this.opts?.not) {
        return `NOT ${renderCol(this.col, this.opts.overrideAlias, alias)} ${
          this.op
        } $${idx}`;
      }
      return `${renderCol(this.col, this.opts?.overrideAlias, alias)} ${
        this.op
      } $${idx}`;
    }
    throw new Error(`not supported`);
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    if (isSensitive(this.value)) {
      return [`{${this.value.value()}}`];
    }
    return [`{${this.value}}`];
  }

  logValues(): any[] {
    if (isSensitive(this.value)) {
      return [`{${this.value.logValue()}}`];
    }
    return [`{${this.value}}`];
  }

  instanceKey(): string {
    if (this.opts?.not) {
      if (this.opts.overrideAlias) {
        return `NOT:${this.opts.overrideAlias}.${this.col}${this.op}${rawValue(
          this.value,
        )}`;
      }
      return `NOT:${this.col}${this.opts?.overrideAlias ?? ""}${
        this.op
      }${rawValue(this.value)}`;
    }
    if (this.opts?.overrideAlias) {
      return `${this.opts.overrideAlias}.${this.col}${this.op}${rawValue(
        this.value,
      )}`;
    }
    return `${this.col}${this.op}${rawValue(this.value)}`;
  }
}

class postgresArrayOperatorList<
  T extends Data,
  K = keyof T,
> extends postgresArrayOperator<T, K> {
  constructor(
    col: K,
    value: any[],
    op: string,
    opts?: postgresArrayOperatorOptions,
  ) {
    super(col, value, op, opts);
  }

  values(): any[] {
    return [
      `{${this.value
        .map((v: any) => {
          if (isSensitive(v)) {
            return v.value();
          }
          return v;
        })
        .join(", ")}}`,
    ];
  }

  logValues(): any[] {
    return [
      `{${this.value
        .map((v: any) => {
          if (isSensitive(v)) {
            return v.logValue();
          }
          return v;
        })
        .join(", ")}}`,
    ];
  }
}

type InClauseOperator = "IN" | "NOT IN";

export class inClause<T extends Data, K = keyof T> implements Clause<T, K> {
  protected op: InClauseOperator = "IN";

  static getPostgresInClauseValuesThreshold() {
    return 70;
  }

  constructor(
    private col: K,
    private value: any[],
    private type = "uuid",
    private overrideAlias?: string | null,
  ) {}

  clause(idx: number, alias?: string, scope?: QueryScope): string {
    // do a simple = when only one item
    if (this.value.length === 1) {
      if (this.op === "IN") {
        return new simpleClause(this.col, this.value[0], "=", {
          overrideAlias: this.overrideAlias,
        }).clause(idx, alias, scope);
      } else {
        return new simpleClause(this.col, this.value[0], "!=", {
          overrideAlias: this.overrideAlias,
        }).clause(idx, alias, scope);
      }
    }

    const postgres = DB.getDialect() === Dialect.Postgres;
    if (postgres && this.value.length) {
      const eq = extensionEquality(
        this.col,
        this.overrideAlias === null ? undefined : (this.overrideAlias ?? alias),
        scope,
      );
      if (eq !== undefined) {
        const col = String(renderCol(this.col, this.overrideAlias, alias));
        const params = this.value.map((_, i) => `$${idx + i}`);
        const match = eq
          ? `${col} ${eq.operator} ANY(ARRAY[${params.join(", ")}]::${eq.type}[])`
          : `(${params.map((p) => unboundEquality(col, p)).join(" OR ")})`;
        return this.op === "IN" ? match : `NOT (${match})`;
      }
    }
    const postgresValuesList =
      postgres &&
      this.value.length >= inClause.getPostgresInClauseValuesThreshold();

    let indices: string[];
    if (postgres) {
      indices = [];
      for (let i = 0; i < this.value.length; i++) {
        if (postgresValuesList) {
          if (i === 0) {
            indices.push(`($${idx}::${this.type})`);
          } else {
            indices.push(`($${idx})`);
          }
        } else {
          indices.push(`$${idx}`);
        }
        idx++;
      }
    } else {
      indices = new Array(this.value.length);
      indices.fill("?", 0);
    }

    let inValue = indices.join(", ");

    // wrap in VALUES list for postgres...
    if (postgresValuesList) {
      inValue = `VALUES${inValue}`;
    }

    return `${renderCol(this.col, this.overrideAlias, alias)} ${
      this.op
    } (${inValue})`;
    // TODO we need to return idx at end to query builder...
    // or anything that's doing a composite query so next clause knows where to start
    // or change to a sqlx.Rebind format
    // here's what sqlx does: https://play.golang.org/p/vPzvYqeAcP0
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    const result: any[] = [];
    for (let value of this.value) {
      result.push(rawValue(value));
    }
    return result;
  }

  logValues(): any[] {
    const result: any[] = [];
    for (let value of this.value) {
      result.push(isSensitive(value) ? value.logValue() : value);
    }
    return result;
  }

  instanceKey(): string {
    if (this.overrideAlias) {
      return `${this.op.toLowerCase()}:${this.overrideAlias}.${
        this.col
      }:${this.values().join(",")}`;
    }
    return `${this.op.toLowerCase()}:${this.col}:${this.values().join(",")}`;
  }
}

export class notInClause<T extends Data, K = keyof T> extends inClause<T, K> {
  protected op: InClauseOperator = "NOT IN";
}

class compositeClause<T extends Data, K = keyof T> implements Clause<T, K> {
  compositeOp: string;

  constructor(
    private clauses: Clause<T, K>[],
    private sep: string,
  ) {
    this.compositeOp = this.sep;
  }

  clause(idx: number, alias?: string, scope?: QueryScope): string {
    let clauses: string[] = [];
    for (const clause of this.clauses) {
      let cls = clause.clause(idx, alias, scope);
      // if composite clause and a different op, add parens so that we enforce order of precedence
      if (clause.compositeOp && clause.compositeOp !== this.sep) {
        cls = `(${cls})`;
      }
      clauses.push(cls);
      idx = idx + clause.values().length;
    }
    return clauses.join(this.sep);
  }

  columns(): K[] {
    const ret: K[] = [];
    for (const cls of this.clauses) {
      ret.push(...cls.columns());
    }
    return ret;
  }

  values(): any[] {
    let result: any[] = [];
    for (const clause of this.clauses) {
      result = result.concat(...clause.values());
    }
    return result;
  }

  logValues(): any[] {
    let result: any[] = [];
    for (const clause of this.clauses) {
      result = result.concat(...clause.logValues());
    }
    return result;
  }

  instanceKey(): string {
    let keys: string[] = [];
    this.clauses.forEach((clause) => {
      if (clause.compositeOp && clause.compositeOp != this.sep) {
        keys.push(`(${clause.instanceKey()})`);
      } else {
        keys.push(clause.instanceKey());
      }
    });
    return keys.join(this.sep);
  }
}

interface tsQueryClauseOptions {
  tsVectorCol?: boolean;
  overrideAlias?: string | null;
}

class tsQueryClause<T extends Data, K = keyof T> implements Clause<T, K> {
  constructor(
    protected col: K,
    protected val: string | TsQuery,
    private opts?: tsQueryClauseOptions,
  ) {}

  private isTsQuery(val: string | TsQuery): val is TsQuery {
    return typeof val !== "string";
  }

  protected getInfo() {
    if (this.isTsQuery(this.val)) {
      return { value: this.val.value, language: this.val.language };
    }
    return {
      language: "english",
      value: this.val,
    };
  }

  clause(idx: number, alias?: string): string {
    const { language } = this.getInfo();
    if (Dialect.Postgres === DB.getDialect()) {
      if (this.opts?.tsVectorCol) {
        return `to_tsvector(${renderCol(
          this.col,
          this.opts.overrideAlias,
          alias,
        )}) @@ ${this.getFunction()}('${language}', $${idx})`;
      }
      return `${renderCol(
        this.col,
        this.opts?.overrideAlias,
        alias,
      )} @@ ${this.getFunction()}('${language}', $${idx})`;
    }
    // FYI this doesn't actually work for sqlite since different
    return `${renderCol(
      this.col,
      this.opts?.overrideAlias,
      alias,
    )} @@ ${this.getFunction()}('${language}', ?)`;
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    const { value } = this.getInfo();
    return [value];
  }

  logValues(): any[] {
    const { value } = this.getInfo();
    return [value];
  }

  protected getFunction(): string {
    return "to_tsquery";
  }

  instanceKey(): string {
    const { language, value } = this.getInfo();
    if (this.opts?.tsVectorCol) {
      if (this.opts.overrideAlias) {
        return `to_tsvector(${this.opts.overrideAlias}.${
          this.col
        })@@${this.getFunction()}:${language}:${value}`;
      }
      return `to_tsvector(${
        this.col
      })@@${this.getFunction()}:${language}:${value}`;
    }
    if (this.opts?.overrideAlias) {
      return `${this.opts.overrideAlias}.${
        this.col
      }@@${this.getFunction()}:${language}:${value}`;
    }
    return `${this.col}@@${this.getFunction()}:${language}:${value}`;
  }
}

class plainToTsQueryClause<T extends Data, K = keyof T> extends tsQueryClause<
  T,
  K
> {
  protected getFunction(): string {
    return "plainto_tsquery";
  }
}

class phraseToTsQueryClause<T extends Data, K = keyof T> extends tsQueryClause<
  T,
  K
> {
  protected getFunction(): string {
    return "phraseto_tsquery";
  }
}

class websearchTosQueryClause<
  T extends Data,
  K = keyof T,
> extends tsQueryClause<T, K> {
  protected getFunction(): string {
    return "websearch_to_tsquery";
  }
}

// postgres array operators
// https://www.postgresql.org/docs/current/functions-array.html

/**
 * creates a clause to determine if the given value is contained in the array stored in the column in the db
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayContainsValue<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperator(col, value, "@>", { overrideAlias });
}

/**
 * creates a clause to determine if every item in the list is stored in the array stored in the column in the db
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayContains<T extends Data, K = keyof T>(
  col: K,
  value: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperatorList(col, value, "@>", { overrideAlias });
}

/**
 * creates a clause to determine if the given value is NOT contained in the array stored in the column in the db
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayNotContainsValue<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperator(col, value, "@>", {
    not: true,
    overrideAlias,
  });
}

/**
 * creates a clause to determine if every item in the list is NOT stored in the array stored in the column in the db
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayNotContains<T extends Data, K = keyof T>(
  col: K,
  value: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperatorList(col, value, "@>", {
    not: true,
    overrideAlias,
  });
}

/**
 * creates a clause to determine if the arrays overlap, that is, do they have any elements in common
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayOverlaps<T extends Data, K = keyof T>(
  col: K,
  value: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperatorList(col, value, "&&", {
    overrideAlias,
  });
}

/**
 * creates a clause to determine if the arrays do not overlap, that is, do they have any elements in common
 * only works with postgres gin indexes
 * https://www.postgresql.org/docs/current/indexes-types.html#INDEXES-TYPES-GIN
 */
export function PostgresArrayNotOverlaps<T extends Data, K = keyof T>(
  col: K,
  value: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new postgresArrayOperatorList(col, value, "&&", {
    not: true,
    overrideAlias,
  });
}

/**
 * @deprecated use PostgresArrayContainsValue
 */
export function ArrayEq<T extends Data, K = keyof T>(
  col: K,
  value: any,
): Clause<T, K> {
  return new arraySimpleClause(col, value, "=");
}

/**
 * @deprecated use PostgresNotArrayContains
 */
export function ArrayNotEq<T extends Data, K = keyof T>(
  col: K,
  value: any,
): Clause<T, K> {
  return new arraySimpleClause(col, value, "!=");
}

export function Eq<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, "=", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function StartsWith<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `${value}%`, "LIKE", {
    overrideAlias,
  });
}

export function EndsWith<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `%${value}`, "LIKE", {
    overrideAlias,
  });
}

export function Contains<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `%${value}%`, "LIKE", {
    overrideAlias,
  });
}

export function StartsWithIgnoreCase<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `${value}%`, "ILIKE", {
    overrideAlias,
  });
}

export function EndsWithIgnoreCase<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `%${value}`, "ILIKE", { overrideAlias });
}

export function ContainsIgnoreCase<T extends Data, K = keyof T>(
  col: K,
  value: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, `%${value}%`, "ILIKE", {
    overrideAlias,
  });
}

export function NotEq<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, "!=", {
    handleNull: new isNotNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function Greater<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, ">", {
    overrideAlias,
  });
}

export function Less<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, "<", { overrideAlias });
}

export function GreaterEq<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, ">=", { overrideAlias });
}

export function LessEq<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause<T, K>(col, value, "<=", { overrideAlias });
}

export function And<T extends Data, K = keyof T>(
  ...args: Clause<T, K>[]
): Clause<T, K> {
  return new compositeClause(args, " AND ");
}

export function AndOptional<T extends Data, K = keyof T>(
  ...args: (Clause<T, K> | undefined)[]
): Clause<T, K> {
  // @ts-ignore
  let filtered: Clause<T, K>[] = args.filter((v) => v !== undefined);
  if (filtered.length === 1) {
    return filtered[0];
  }
  return And(...filtered);
}

export function Or<T extends Data, K = keyof T>(
  ...args: Clause<T, K>[]
): Clause<T, K> {
  return new compositeClause(args, " OR ");
}

export function OrOptional<T extends Data, K = keyof T>(
  ...args: (Clause<T, K> | undefined)[]
): Clause<T, K> {
  // @ts-ignore
  let filtered: Clause<T, K>[] = args.filter((v) => v !== undefined);
  if (filtered.length === 1) {
    return filtered[0];
  }
  return Or(...filtered);
}

/**
 * @deprecated use UUidIn, TextIn, IntegerIn, or TypeIn
 */
export function In<T extends Data, K = keyof T>(
  col: K,
  ...values: any
): Clause<T, K>;

/**
 * @deprecated use UUidIn, TextIn, IntegerIn, or TypeIn
 */
export function In<T extends Data, K = keyof T>(
  col: K,
  values: any[],
  type?: string,
): Clause<T, K>;

export function In<T extends Data, K = keyof T>(...args: any[]): Clause<T, K> {
  if (args.length < 2) {
    throw new Error(`invalid args passed to In`);
  }
  // 2nd overload
  if (Array.isArray(args[1])) {
    return new inClause(args[0], args[1], args[2]);
  }
  return new inClause(args[0], args.slice(1));
}

export function UuidIn<T extends Data, K = keyof T>(
  col: K,
  values: ID[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new inClause(col, values, "uuid", overrideAlias);
}

export function IntegerIn<T extends Data, K = keyof T>(
  col: K,
  values: number[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new inClause(col, values, "integer", overrideAlias);
}

export function TextIn<T extends Data, K = keyof T>(
  col: K,
  values: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new inClause(col, values, "text", overrideAlias);
}

/*
 * if not uuid or text, pass the db type that can be used to cast this query
 * if we end up with a large list of ids
 */
export function DBTypeIn<T extends Data, K = keyof T>(
  col: K,
  values: any[],
  typ: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new inClause(col, values, typ, overrideAlias);
}

export function UuidNotIn<T extends Data, K = keyof T>(
  col: K,
  values: ID[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new notInClause(col, values, "uuid", overrideAlias);
}

export function IntegerNotIn<T extends Data, K = keyof T>(
  col: K,
  values: number[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new notInClause(col, values, "integer", overrideAlias);
}

export function TextNotIn<T extends Data, K = keyof T>(
  col: K,
  values: any[],
  overrideAlias?: string | null,
): Clause<T, K> {
  return new notInClause(col, values, "text", overrideAlias);
}

/*
 * if not uuid or text, pass the db type that can be used to cast this query
 * if we end up with a large list of ids
 */
export function DBTypeNotIn<T extends Data, K = keyof T>(
  col: K,
  values: any[],
  typ: string,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new notInClause(col, values, typ, overrideAlias);
}

interface TsQuery {
  // todo lang ::reconfig
  language: "english" | "french" | "german" | "simple";
  value: string;
}

// if string defaults to english
// https://www.postgresql.org/docs/current/textsearch-controls.html#TEXTSEARCH-PARSING-QUERIES
// to_tsquery
// plainto_tsquery
// phraseto_tsquery;
// websearch_to_tsquery
export function TsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new tsQueryClause(col, val, { overrideAlias });
}

export function PlainToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new plainToTsQueryClause(col, val, { overrideAlias });
}

export function PhraseToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new phraseToTsQueryClause(col, val, { overrideAlias });
}

export function WebsearchToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new websearchTosQueryClause(col, val, { overrideAlias });
}

// TsVectorColTsQuery is used when the column is not a tsvector field e.g.
// when there's an index just on the field and is not a combination of multiple fields
export function TsVectorColTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new tsQueryClause(col, val, { tsVectorCol: true, overrideAlias });
}

// TsVectorPlainToTsQuery is used when the column is not a tsvector field e.g.
// when there's an index just on the field and is not a combination of multiple fields
// TODO do these 4 need TsQuery because would be nice to have language?
// it seems to default to the config of the column
export function TsVectorPlainToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new plainToTsQueryClause(col, val, {
    tsVectorCol: true,
    overrideAlias,
  });
}

// TsVectorPhraseToTsQuery is used when the column is not a tsvector field e.g.
// when there's an index just on the field and is not a combination of multiple fields
export function TsVectorPhraseToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new phraseToTsQueryClause(col, val, {
    tsVectorCol: true,
    overrideAlias,
  });
}

// TsVectorWebsearchToTsQuery is used when the column is not a tsvector field e.g.
// when there's an index just on the field and is not a combination of multiple fields
export function TsVectorWebsearchToTsQuery<T extends Data, K = keyof T>(
  col: K,
  val: string | TsQuery,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new websearchTosQueryClause(col, val, {
    tsVectorCol: true,
    overrideAlias,
  });
}

// TODO would be nice to support this with building blocks but not supporting for now
// AND: foo & bar,
// OR: foo | bar
// followed by: foo <-> bar
// NOT: !foo
// starts_with: theo:*

// wrap a query in the db with this to ensure that it doesn't show up in the logs
// e.g. if querying for password, SSN, etc
// we'll pass the right fields to query and log something along the lines of `****`
export function sensitiveValue(val: any): SensitiveValue {
  return {
    value() {
      return val;
    },
    logValue() {
      return "*".repeat(`${val}`.length);
    },
  };
}

// JSON member names are SQL string literals, not identifiers or expressions.
function jsonMemberLiteral(field: string): string {
  if (DB.getDialect() === Dialect.SQLite) {
    // SQLite treats operands starting with $ as paths; always encode a literal member path.
    field = `$.${JSON.stringify(field)}`;
  }
  const quoted = field.replace(/'/g, "''");
  if (DB.getDialect() === Dialect.Postgres && quoted.includes("\\")) {
    return `E'${quoted.replace(/\\/g, "\\\\")}'`;
  }
  return `'${quoted}'`;
}

// These don't return Clauses but return helpful things that can be passed to clauses

// https://www.postgresql.org/docs/12/functions-json.html#FUNCTIONS-JSON-OP-TABLE
// see test in db_clause.test.ts
// unclear best time to use this...
export function JSONObjectFieldKeyASJSON<T extends Data, K = keyof T>(
  col: K,
  field: string,
  overrideAlias?: string | null,
): keyof T {
  // type as keyof T to make it easier to use in other queries
  return `${renderCol(col, overrideAlias)}->${jsonMemberLiteral(field)}`;
}

export function JSONObjectFieldKeyAsText<T extends Data, K = keyof T>(
  col: K,
  field: string,
  overrideAlias?: string | null,
): keyof T {
  // type as keyof T to make it easier to use in other queries
  return `${renderCol(col, overrideAlias)}->>${jsonMemberLiteral(field)}`;
}

// can't get this to work...
// https://www.postgresql.org/docs/12/functions-json.html#FUNCTIONS-JSON-OP-TABLE
// export function ArrayIndexAsText(col: string, index: number) {
//   return `${col}->>${index}`;
// }

type predicate = "==" | ">" | "<" | "!=" | ">=" | "<=";

class jSONPathValuePredicateClause<T extends Data, K = keyof T>
  implements Clause<T, K>
{
  constructor(
    protected col: K,
    protected path: string,
    protected value: any,
    private pred: predicate,
    private overrideAlias?: string | null,
  ) {}

  clause(idx: number, alias?: string): string {
    if (DB.getDialect() !== Dialect.Postgres) {
      throw new Error(`not supported`);
    }
    return `${renderCol(this.col, this.overrideAlias, alias)} @@ $${idx}`;
  }

  columns(): K[] {
    return [this.col];
  }

  private wrap(val: any) {
    return `${this.path} ${this.pred} ${JSON.stringify(val)}`;
  }

  values(): any[] {
    if (isSensitive(this.value)) {
      return [this.wrap(this.value.value())];
    }

    return [this.wrap(this.value)];
  }

  logValues(): any[] {
    if (isSensitive(this.value)) {
      return [this.wrap(this.value.logValue())];
    }
    return [this.wrap(this.value)];
  }

  instanceKey(): string {
    if (this.overrideAlias) {
      return `${this.overrideAlias}.${this.col}${this.path}${rawValue(
        this.value,
      )}${this.pred}`;
    }
    return `${this.col}${this.path}${rawValue(this.value)}${this.pred}`;
  }
}

// https://www.postgresql.org/docs/12/functions-json.html#FUNCTIONS-JSON-OP-TABLE
export function JSONPathValuePredicate<T extends Data, K = keyof T>(
  dbCol: K,
  path: string,
  val: any,
  pred: predicate,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new jSONPathValuePredicateClause(
    dbCol,
    path,
    val,
    pred,
    overrideAlias,
  );
}

export function JSONKeyExists<T extends Data, K = keyof T>(
  dbCol: K,
  val: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(dbCol, val, "?", {
    // TODO ola: does isNullClause make sense here???
    handleNull: new isNullClause(dbCol, overrideAlias),
    overrideAlias,
  });
}

export function JSONBKeyInList<T extends Data, K = keyof T>(
  dbCol: K,
  jsonCol: string,
  val: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  const opts: QueryableDataOptions = {
    fields: ["1"],
    tableName: `jsonb_array_elements(${renderCol(
      dbCol,
      overrideAlias,
    )}) AS json_element`,
    // @ts-ignore
    clause: And(
      JSONKeyExists("json_element", jsonCol),
      // @ts-ignore
      Eq(JSONObjectFieldKeyAsText<T, K>("json_element", jsonCol), val),
    ),
  };
  return new existsQueryClause(opts);
}

export function JSONKeyInList<T extends Data, K = keyof T>(
  dbCol: K,
  jsonCol: string,
  val: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  const opts: QueryableDataOptions = {
    fields: ["1"],
    tableName: `json_array_elements(${renderCol(
      dbCol,
      overrideAlias,
    )}) AS json_element`,
    // @ts-ignore
    clause: And(
      JSONKeyExists("json_element::jsonb", jsonCol),
      // @ts-ignore
      Eq(JSONObjectFieldKeyAsText<T, K>("json_element", jsonCol), val),
    ),
  };
  return new existsQueryClause(opts);
}

// TODO need a better name for this lol
// this assumes we're doing the same direction twice which isn't necessarily accurate in the future...
class paginationMultipleColumnsSubQueryClause<T extends Data, K = keyof T>
  implements Clause<T, K>
{
  constructor(
    private col: K,
    private op: string,
    private tableName: string,
    private uniqueCol: K,
    private val: any,
    private overrideAlias?: string | null,
  ) {}

  private buildSimpleQuery(clause: Clause<T, K>, idx: number, alias?: string) {
    return `SELECT ${renderCol(this.col, this.overrideAlias, alias)} FROM ${
      this.tableName
    } WHERE ${clause.clause(idx, alias)}`;
  }

  clause(idx: number, alias?: string): string {
    const eq1 = this.buildSimpleQuery(
      Eq(this.uniqueCol, this.val, this.overrideAlias),
      idx,
      alias,
    );
    const eq2 = this.buildSimpleQuery(
      Eq(this.uniqueCol, this.val, this.overrideAlias),
      idx + 1,
      alias,
    );
    const op = new simpleClause(this.uniqueCol, this.val, this.op, {
      overrideAlias: this.overrideAlias,
    }).clause(idx + 2, alias);

    // nest in () to make sure it's scoped correctly
    return `(${renderCol(this.col, this.overrideAlias, alias)} ${
      this.op
    } (${eq1}) OR (${renderCol(
      this.col,
      this.overrideAlias,
      alias,
    )} = (${eq2}) AND ${op}))`;
  }

  columns(): K[] {
    return [this.col];
  }

  values(): any[] {
    return [this.val, this.val, this.val];
  }

  logValues(): any[] {
    const log = isSensitive(this.val) ? this.val.logValue() : this.val;
    return [log, log, log];
  }

  instanceKey(): string {
    if (this.overrideAlias) {
      return `${this.overrideAlias}.${this.col}-${this.op}-${this.tableName}-${this.overrideAlias}.${this.uniqueCol}-${this.val}`;
    }
    return `${this.col}-${this.op}-${this.tableName}-${this.uniqueCol}-${this.val}`;
  }
}

export function PaginationMultipleColsSubQuery<T extends Data, K = keyof T>(
  col: K,
  op: string,
  tableName: string,
  uniqueCol: K,
  val: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new paginationMultipleColumnsSubQueryClause(
    col,
    op,
    tableName,
    uniqueCol,
    val,
    overrideAlias,
  );
}

export type PaginationUnboundColsQueryOrdering<T extends Data, K = keyof T> = {
  sortCol: K;
  direction: "ASC" | "DESC";
  sortValue: string | number | null;
  nullsPlacement?: "first" | "last";
  overrideAlias?: string | null;
};

/**
 * When paginating over multiple ordered columns, we need to construct a nested
 * set of clauses to correctly filter. The resulting query will be structured as
 * a group of nested ANDs and ORs.
 *
 * The four cases for each ordering entry are:
 *
 * 1) When sorting in ASC order with null placement LAST (e.g., [1,2,3,null,null])
 *    a) If the sort value is not null, then it needs to check for values greater than the
 *       sort value OR null values.
 *    b) If the sort value is null, then it needs to check for null values only.
 * 2) When sorting in ASC order with null placement FIRST (e.g., [null,null,1,2,3])
 *    a) If the sort value is not null, then it needs to check for values greater than the
 *       sort value.
 *    b) If the sort value is null, then there will be no check for this value since all
 *       possible values are greater than or equal to null.
 * 3) When sorting in DESC order with null placement LAST (e.g., [1,2,3,null,null])
 *    a) If the sort value is not null, then it needs to check for values less than the
 *       sort value OR null values.
 *    b) If the sort value is null, then it needs to check for null values only.
 * 4) When sorting in DESC order with null placement FIRST (e.g., [null,null,1,2,3])
 *    a) If the sort value is not null, then it needs to check for values less than the
 *       sort value.
 *    b) If the sort value is null, then there will be no check for this value since all
 *       possible values are less than or equal to null.
 *
 * Each ordering entry will do the above check OR'ed with the following ordering entry and
 * an equals check. For instance, given a set of ordering [{col1, less1}, {col2, greater2}],
 * the function will construct a query that looks like:
 *
 * col1 < $1 OR (col1 = $1 AND col2 > $2)
 *
 * In english: each ordering entry will check for values lesser/greater than the supplied value,
 * OR equal to the supplied value AND matching the next ordering entry. For the last ordering entry,
 * it will not check for values equal to the supplied value.
 */
export function PaginationUnboundColsQuery<T extends Data, K = keyof T>(
  ordering: PaginationUnboundColsQueryOrdering<T, K>[],
): Clause<T, K> | undefined {
  if (ordering.length === 0) {
    throw new Error("Must provide at least one ordering.");
  }
  let nesting: Clause<T, K> | undefined;
  // We reverse the order of the ordering array so that we can build the query from the inner-most
  // clause and work our way outwards
  ordering
    .reverse()
    .forEach(
      ({ sortCol, direction, sortValue, nullsPlacement, overrideAlias }) => {
        const nullsOrder =
          nullsPlacement ?? (direction === "DESC" ? "first" : "last");
        const clauseFn = direction === "DESC" ? Less : Greater;
        const baseClause = clauseFn(sortCol, sortValue, overrideAlias);
        const compoundClause =
          sortValue !== null
            ? nullsOrder === "last" // There is a non-null value to compare against
              ? Or(baseClause, Eq(sortCol, null, overrideAlias)) // If nulls are last, then we need to compare the value and accept nulls
              : And(baseClause, NotEq(sortCol, null, overrideAlias)) // If nulls are first, then we need to compare the value and reject nulls
            : nullsOrder === "last" // The value to compare against is null
              ? Eq(sortCol, null, overrideAlias) // If nulls are last, then we only accept nulls
              : undefined; // If nulls first then any all values are accepted

        // This will connect the compound clause to the previous clause for when the matching DB value equals the sort value
        // E.g. if compoundClause is `col1 < $1` and nesting is `col2 < $2`, then the result will be
        // `col1 < $1 OR (col1 = $1 AND col2 < $2)`
        if (compoundClause) {
          if (sortValue !== null) {
            nesting = nesting
              ? Or(
                  compoundClause,
                  And(Eq(sortCol, sortValue, overrideAlias), nesting),
                )
              : compoundClause;
          } else {
            nesting = nesting ? And(compoundClause, nesting) : compoundClause;
          }
        }
      },
    );
  return nesting;
}

export function PaginationMultipleColsQuery<T extends Data, K = keyof T>(
  sortCol: K,
  cursorCol: K,
  less: boolean, // if true, <, if false, >
  sortValue: any,
  cursorValue: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  const clauseFn = less ? Less : Greater;
  return And(
    Or(
      clauseFn(sortCol, sortValue, overrideAlias),
      And(
        Eq(sortCol, sortValue, overrideAlias),
        clauseFn(cursorCol, cursorValue, overrideAlias),
      ),
    ),
  );
}

// These 5 are used on the RHS of an expression
export function Add<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(col, value, "+", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function Subtract<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(col, value, "-", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function Multiply<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(col, value, "*", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function Divide<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(col, value, "/", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function Modulo<T extends Data, K = keyof T>(
  col: K,
  value: any,
  overrideAlias?: string | null,
): Clause<T, K> {
  return new simpleClause(col, value, "%", {
    handleNull: new isNullClause(col, overrideAlias),
    overrideAlias,
  });
}

export function getCombinedClause<V extends Data = Data, K = keyof V>(
  options: Pick<SelectDataOptions, "clause">,
  cls: Clause<V, K>,
  checkIntersection?: boolean,
): Clause<V, K>;
export function getCombinedClause<V extends Data = Data, K = keyof V>(
  options: Pick<SelectDataOptions, "clause">,
  cls: Clause<V, K> | undefined,
  checkIntersection?: boolean,
): Clause<V, K> | undefined;
export function getCombinedClause<V extends Data = Data, K = keyof V>(
  options: Pick<SelectDataOptions, "clause">,
  cls: Clause<V, K> | undefined,
  checkIntersection = false,
): Clause<V, K> | undefined {
  if (options.clause) {
    let optionClause: Clause | undefined;
    if (typeof options.clause === "function") {
      optionClause = options.clause();
    } else {
      optionClause = options.clause;
    }
    if (optionClause) {
      let and = true;
      if (checkIntersection) {
        // this should be the smaller one
        const transformedCols = new Set<K | string | number>(
          optionClause.columns(),
        );
        const queriedCols = cls?.columns() ?? [];
        const has = new Set<K | string | number>();
        for (const col of queriedCols) {
          if (transformedCols.has(col)) {
            has.add(col);
          }
        }
        and = transformedCols.size > 0 && has.size !== transformedCols.size;
      }
      if (and) {
        // @ts-expect-error different types
        cls = AndOptional(cls, optionClause);
      }
    }
  }
  return cls;
}

export function Expression<T extends Data, K = keyof T>(
  expression: string,
): Clause<T, K> {
  return new simpleExpression(expression);
}

export function ParameterizedExpression(
  key: string,
  expression: (idx: number, alias?: string) => string,
  values: any[],
  logValues?: any[],
): QueryExpression {
  return new parameterizedExpression(key, expression, values, logValues);
}
