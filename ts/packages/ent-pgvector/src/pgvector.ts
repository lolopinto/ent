import {
  type Clause,
  BaseField,
  DB,
  type DBExtension,
  DBType,
  type Field,
  type FieldOptions,
  type Index,
  ParameterizedExpression,
  type QueryExpression,
  registerExtensionRuntime,
  type SelectExpressionField,
  type OrderByOption,
  type Type,
} from "@snowtop/ent";

export type VectorLike = number[] | Float32Array | Float64Array;

export type VectorMetric = "l2" | "cosine" | "inner_product" | "l1";

export interface VectorSchemaOptions {
  /** PostgreSQL schema containing the pgvector extension, as a raw identifier. */
  schema?: string;
}

export interface VectorFieldOptions extends FieldOptions {
  dimensions: number;
}

export interface VectorExpressionOptions extends VectorSchemaOptions {
  metric?: VectorMetric;
  key?: string;
}

export interface VectorDistanceFieldOptions extends VectorExpressionOptions {
  alias?: string;
}

export interface VectorOrderByOptions extends VectorExpressionOptions {
  alias?: string;
  columnAlias?: string;
  direction?: "ASC" | "DESC";
  nullsPlacement?: "first" | "last";
}

export interface NearestNeighborOptions extends VectorOrderByOptions {
  fieldAlias?: string;
}

export interface HNSWIndexOptions {
  name: string;
  column: string;
  metric?: VectorMetric;
  concurrently?: boolean;
  where?: string;
  m?: number;
  efConstruction?: number;
}

export interface IVFFlatIndexOptions {
  name: string;
  column: string;
  metric?: VectorMetric;
  concurrently?: boolean;
  where?: string;
  lists: number;
}

const VECTOR_EXTENSION_NAME = "vector";
const VECTOR_TYPE_NAME = "vector";
const DEFAULT_DISTANCE_ALIAS = "distance";

const VECTOR_OPERATORS: Record<VectorMetric, string> = {
  l2: "<->",
  cosine: "<=>",
  inner_product: "<#>",
  l1: "<+>",
};

const VECTOR_OPERATOR_CLASSES: Record<VectorMetric, string> = {
  l2: "vector_l2_ops",
  cosine: "vector_cosine_ops",
  inner_product: "vector_ip_ops",
  l1: "vector_l1_ops",
};

function isTypedNumericArray(value: unknown): value is Float32Array | Float64Array {
  return (
    ArrayBuffer.isView(value) &&
    !(value instanceof DataView) &&
    (value instanceof Float32Array || value instanceof Float64Array)
  );
}

function normalizeMetric(metric?: VectorMetric): VectorMetric {
  return metric ?? "cosine";
}

function renderColumn(column: string, alias?: string) {
  if (column.includes(".")) {
    return column;
  }
  if (alias) {
    return `${alias}.${column}`;
  }
  return column;
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function vectorKey(
  prefix: string,
  column: string,
  metric: VectorMetric,
  vector: string,
  schema: string,
) {
  return `${schemaPrefix(schema)}${prefix}:${column}:${metric}:${vector.length}:${hashString(vector)}`;
}

function validatePositiveInteger(value: number, name: string) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

export function normalizeVector(
  value: VectorLike,
  dimensions?: number,
): number[] {
  let entries: number[];
  if (Array.isArray(value)) {
    entries = [...value];
  } else if (isTypedNumericArray(value)) {
    entries = Array.from(value);
  } else {
    throw new Error("vector value must be a number[] or float typed array");
  }

  if (dimensions !== undefined) {
    validatePositiveInteger(dimensions, "dimensions");
    if (entries.length !== dimensions) {
      throw new Error(
        `vector value must have ${dimensions} dimensions; received ${entries.length}`,
      );
    }
  }

  entries.forEach((entry, idx) => {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new Error(`vector value at index ${idx} must be a finite number`);
    }
  });

  return entries;
}

export function serializeVector(vector: VectorLike, dimensions?: number): string {
  return `[${normalizeVector(vector, dimensions).join(",")}]`;
}

export function parseVectorLiteral(value: string | null | undefined): number[] | null | undefined {
  if (value === null || value === undefined) {
    return value;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return [];
  }
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error(`invalid vector literal ${value}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") {
    return [];
  }
  return inner.split(",").map((entry, idx) => {
    const parsed = Number(entry.trim());
    if (!Number.isFinite(parsed)) {
      throw new Error(`invalid vector element at index ${idx} in ${value}`);
    }
    return parsed;
  });
}

function vectorSchema(explicit?: string): string {
  // Older peer releases only expose explicitly configured installations.
  const db = DB.instance?.db;
  const schema = explicit ??
    ("getExtensionSchema" in DB && typeof DB.getExtensionSchema === "function"
      ? DB.getExtensionSchema(VECTOR_EXTENSION_NAME)
      : db?.extensions?.find((ext) => ext.name === VECTOR_EXTENSION_NAME)?.installSchema);
  if (schema === undefined) {
    throw new Error("Configure vector.installSchema in ent.config.ts and call loadConfig before building vector queries, or pass schema explicitly");
  }
  return schema;
}

function schemaPrefix(schema: string): string {
  if (schema === "" || schema.includes("\0")) {
    throw new Error(
      "pgvector schema must be a non-empty PostgreSQL identifier",
    );
  }
  return `"${schema.replace(/"/g, '""')}".`;
}

// A database may have pgvector installed outside every application search path.
// Resolve once per DB instance so replacing the pool cannot reuse another DB's schema.
const vectorSchemas = new WeakMap<DB, string>();

export async function getVectorSchema(db = DB.getInstance()): Promise<string> {
  const cached = vectorSchemas.get(db);
  if (cached) {
    return cached;
  }
  const { rows } = await db.getPool().query(
    `SELECT ns.nspname AS schema
       FROM pg_catalog.pg_extension AS ext
       JOIN pg_catalog.pg_namespace AS ns ON ns.oid = ext.extnamespace
      WHERE ext.extname = 'vector'`,
  );
  const schema = rows[0]?.schema;
  if (!schema) {
    throw new Error("pgvector extension is not installed");
  }
  vectorSchemas.set(db, schema);
  return schema;
}

function distanceSQL(
  column: string,
  metric: VectorMetric,
  idx: number,
  schema: string,
): string {
  const prefix = schemaPrefix(schema);
  const operator = VECTOR_OPERATORS[metric];
  const op = `OPERATOR(${prefix}${operator})`;
  return `${column} ${op} $${idx}::${prefix}vector`;
}

export function getVectorOperatorClass(metric?: VectorMetric): string {
  return VECTOR_OPERATOR_CLASSES[normalizeMetric(metric)];
}

function buildDistanceExpression(
  column: string,
  vector: VectorLike,
  options?: VectorExpressionOptions,
): QueryExpression {
  const metric = normalizeMetric(options?.metric);
  const serialized = serializeVector(vector);
  const schema = vectorSchema(options?.schema);
  return ParameterizedExpression(
    options?.key ??
      vectorKey("distance", column, metric, serialized, schema),
    (idx, alias) =>
      distanceSQL(renderColumn(column, alias), metric, idx, schema),
    [serialized],
  );
}

class WithinDistanceClause implements Clause {
  constructor(
    private column: string,
    private vector: string,
    private maxDistance: number,
    private metric: Exclude<VectorMetric, "inner_product">,
    private schema: string,
  ) {}

  clause(idx: number, alias?: string): string {
    return `${distanceSQL(renderColumn(this.column, alias), this.metric, idx, this.schema)} < $${idx + 1}`;
  }

  columns(): never[] {
    return [];
  }

  values(): any[] {
    return [this.vector, this.maxDistance];
  }

  logValues(): any[] {
    return [this.vector, this.maxDistance];
  }

  instanceKey(): string {
    return `${vectorKey("within", this.column, this.metric, this.vector, this.schema)}:<${this.maxDistance}`;
  }
}

export class VectorField extends BaseField implements Field {
  type: Type;
  dimensions: number;
  hideFromGraphQL = true;

  constructor(dimensions: number) {
    super();
    validatePositiveInteger(dimensions, "dimensions");
    this.dimensions = dimensions;
    this.type = {
      dbType: DBType.String,
      type: "number[]",
      postgresType: `vector(${dimensions})`,
      dbExtension: VECTOR_EXTENSION_NAME,
    };
  }

  valid(value: any): boolean {
    try {
      normalizeVector(value, this.dimensions);
      return true;
    } catch {
      return false;
    }
  }

  format(value: any): any {
    return serializeVector(value, this.dimensions);
  }
}

export function VectorType(options: VectorFieldOptions): VectorField {
  const { dimensions, ...fieldOptions } = options;
  const field = new VectorField(dimensions);
  return Object.assign(field, fieldOptions);
}

export function PgVectorExtension(
  extension: Omit<DBExtension, "name"> = {},
): DBExtension {
  if ("runtimeSchemas" in extension) {
    throw new Error("Remove runtimeSchemas from PgVectorExtension. Use installSchema.");
  }
  return {
    name: VECTOR_EXTENSION_NAME,
    provisionedBy:
      extension.provisionedBy ?? (extension.managed === false ? "external" : "ent"),
    dropCascade: extension.dropCascade === true,
    ...extension,
  };
}

export function l2Distance(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  return buildDistanceExpression(column, vector, { ...options, metric: "l2" });
}

export function cosineDistance(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  return buildDistanceExpression(column, vector, {
    ...options,
    metric: "cosine",
  });
}

export function l1Distance(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  return buildDistanceExpression(column, vector, { ...options, metric: "l1" });
}

export function negativeInnerProduct(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  return buildDistanceExpression(column, vector, {
    ...options,
    metric: "inner_product",
  });
}

export function maxInnerProduct(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  const serialized = serializeVector(vector);
  const schema = vectorSchema(options?.schema);
  return ParameterizedExpression(
    options?.key ??
      `${vectorKey("max_inner_product", column, "inner_product", serialized, schema)}:* -1`,
    (idx, alias) =>
      `(${distanceSQL(renderColumn(column, alias), "inner_product", idx, schema)}) * -1`,
    [serialized],
  );
}

export function cosineSimilarity(
  column: string,
  vector: VectorLike,
  options?: Omit<VectorExpressionOptions, "metric">,
): QueryExpression {
  const serialized = serializeVector(vector);
  const schema = vectorSchema(options?.schema);
  return ParameterizedExpression(
    options?.key ??
      `${vectorKey("cosine_similarity", column, "cosine", serialized, schema)}:1-`,
    (idx, alias) =>
      `1 - (${distanceSQL(renderColumn(column, alias), "cosine", idx, schema)})`,
    [serialized],
  );
}

type DistanceMetric = Exclude<VectorMetric, "inner_product">;

export function withinDistance(
  column: string,
  vector: VectorLike,
  maxDistance: number,
  options:
    | DistanceMetric
    | (VectorSchemaOptions & { metric?: DistanceMetric }) = "l2",
): Clause {
  if (!Number.isFinite(maxDistance)) {
    throw new Error("maxDistance must be a finite number");
  }
  return new WithinDistanceClause(
    column,
    serializeVector(vector),
    maxDistance,
    typeof options === "string" ? options : options.metric ?? "l2",
    vectorSchema(typeof options === "string" ? undefined : options.schema),
  );
}

export function vectorDistanceField(
  column: string,
  vector: VectorLike,
  options: VectorDistanceFieldOptions = {},
): SelectExpressionField {
  const metric = normalizeMetric(options.metric);
  return {
    alias: options.alias ?? DEFAULT_DISTANCE_ALIAS,
    expression: buildDistanceExpression(column, vector, {
      ...options,
      metric,
    }),
  };
}

export function vectorDistanceOrderBy(
  column: string,
  vector: VectorLike,
  options: VectorOrderByOptions = {},
): OrderByOption {
  const metric = normalizeMetric(options.metric);
  return {
    column: options.columnAlias ?? DEFAULT_DISTANCE_ALIAS,
    direction: options.direction ?? "ASC",
    alias: options.alias,
    nullsPlacement: options.nullsPlacement,
    expression: buildDistanceExpression(column, vector, {
      ...options,
      metric,
    }),
  };
}

export function nearestNeighbor(
  column: string,
  vector: VectorLike,
  options: NearestNeighborOptions = {},
): { field: SelectExpressionField; orderBy: OrderByOption } {
  const alias = options.fieldAlias ?? DEFAULT_DISTANCE_ALIAS;
  return {
    field: vectorDistanceField(column, vector, {
      ...options,
      alias,
    }),
    orderBy: vectorDistanceOrderBy(column, vector, {
      ...options,
      columnAlias: alias,
    }),
  };
}

export function HNSWIndex(options: HNSWIndexOptions): Index {
  const metric = normalizeMetric(options.metric);
  const indexParams: Record<string, string | number | boolean> = {};
  if (options.m !== undefined) {
    validatePositiveInteger(options.m, "m");
    indexParams.m = options.m;
  }
  if (options.efConstruction !== undefined) {
    validatePositiveInteger(options.efConstruction, "efConstruction");
    indexParams.ef_construction = options.efConstruction;
  }
  return {
    name: options.name,
    columns: [options.column],
    indexType: "hnsw",
    ops: {
      [options.column]: getVectorOperatorClass(metric),
    },
    indexParams,
    dbExtension: VECTOR_EXTENSION_NAME,
    concurrently: options.concurrently,
    where: options.where,
  };
}

export function IVFFlatIndex(options: IVFFlatIndexOptions): Index {
  const metric = normalizeMetric(options.metric);
  validatePositiveInteger(options.lists, "lists");
  return {
    name: options.name,
    columns: [options.column],
    indexType: "ivfflat",
    ops: {
      [options.column]: getVectorOperatorClass(metric),
    },
    indexParams: {
      lists: options.lists,
    },
    dbExtension: VECTOR_EXTENSION_NAME,
    concurrently: options.concurrently,
    where: options.where,
  };
}

export const pgvectorRuntimeHandler = {
  name: VECTOR_EXTENSION_NAME,
  types: [
    {
      name: VECTOR_TYPE_NAME,
      parse: parseVectorLiteral,
    },
  ],
};

registerExtensionRuntime(pgvectorRuntimeHandler);
