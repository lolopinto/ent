import { buildQueryData, DB, loadConfig } from "@snowtop/ent";
import {
  HNSWIndex,
  IVFFlatIndex,
  PgVectorExtension,
  VectorType,
  cosineSimilarity,
  getVectorSchema,
  l1Distance,
  l2Distance,
  maxInnerProduct,
  negativeInnerProduct,
  nearestNeighbor,
  parseVectorLiteral,
  pgvectorRuntimeHandler,
  serializeVector,
  withinDistance,
} from "./pgvector";

beforeEach(() => {
  loadConfig({ extensions: [{ name: "vector", installSchema: "public" }] });
});

test("queries require an installation or an explicit schema", () => {
  loadConfig({ extensions: [] });
  expect(() => l2Distance("v", [1])).toThrow("ent.config.ts");
  expect(l2Distance("v", [1], { schema: "shared" }).clause(1)).toContain('"shared".');
  expect(DB.instance).toBeUndefined();
});

describe("ent-pgvector", () => {
  test("PgVectorExtension uses ergonomic defaults", () => {
    expect(PgVectorExtension()).toEqual({
      name: "vector",
      provisionedBy: "ent",
      dropCascade: false,
    });
  });

  test("VectorType validates and formats vectors", () => {
    const field = VectorType({ dimensions: 3 });
    expect(field.valid([1, 2, 3])).toBe(true);
    expect(field.valid([1, 2])).toBe(false);
    expect(field.format([1, 2, 3])).toBe("[1,2,3]");
    expect(() => field.format([1, Number.NaN, 3])).toThrow(
      /finite number/,
    );
    expect(serializeVector(new Float32Array([1, 2, 3]), 3)).toBe("[1,2,3]");
  });

  test("vector query helpers build expression-backed queries", () => {
    const nearest = nearestNeighbor("embedding", [0.1, 0.2, 0.3], {
      metric: "cosine",
      fieldAlias: "distance",
    });
    const similarity = cosineSimilarity("embedding", [0.1, 0.2, 0.3], {
      key: "similarity",
    });
    const queryData = buildQueryData({
      tableName: "note_chunks",
      alias: "nc",
      fields: ["id", nearest.field, { alias: "similarity", expression: similarity }],
      clause: withinDistance("embedding", [0.1, 0.2, 0.3], 0.45, "cosine"),
      orderby: [nearest.orderBy],
      limit: 5,
    });

    expect(queryData.query).toBe(
      "SELECT nc.id, nc.embedding OPERATOR(\"public\".<=>) $1::\"public\".vector AS distance, 1 - (nc.embedding OPERATOR(\"public\".<=>) $2::\"public\".vector) AS similarity FROM note_chunks AS nc WHERE nc.embedding OPERATOR(\"public\".<=>) $3::\"public\".vector < $4 ORDER BY nc.embedding OPERATOR(\"public\".<=>) $5::\"public\".vector ASC LIMIT 5",
    );
    expect(queryData.values).toEqual([
      "[0.1,0.2,0.3]",
      "[0.1,0.2,0.3]",
      "[0.1,0.2,0.3]",
      0.45,
      "[0.1,0.2,0.3]",
    ]);
  });

  test("uses the configured installation for all query references", () => {
    loadConfig({ extensions: [{ name: "vector", installSchema: "addons" }] });
    const distance = 'v OPERATOR("addons".<->) $1::"addons".vector';
    expect(l2Distance("v", [1]).clause(1)).toBe(distance);
    expect(withinDistance("v", [1], 2).clause(1)).toBe(distance + " < $2");
  });

  test("resolves pgvector per database and retries missing installations", async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ schema: "extensions" }] })
      .mockResolvedValueOnce({ rows: [{ schema: "public" }] });
    const db = () => ({ getPool: () => ({ query }) }) as unknown as DB;
    const first = db();
    await expect(getVectorSchema(first)).rejects.toThrow("not installed");
    expect(await getVectorSchema(first)).toBe("extensions");
    expect(await getVectorSchema(first)).toBe("extensions");
    expect(await getVectorSchema(db())).toBe("public");
    expect(query).toHaveBeenCalledTimes(3);
  });

  test("qualifies query operators and casts while keeping schema inputs portable", () => {
    const schema = 'Shared "Vectors"';
    const prefix = '"Shared ""Vectors""".';
    const options = { schema };
    expect(VectorType({ dimensions: 6 }).type.postgresType).toBe("vector(6)");
    for (const [build, op] of [
      [l2Distance, "<->"],
      [l1Distance, "<+>"],
      [negativeInnerProduct, "<#>"],
    ] as const) {
      const expression = build("embedding", [1, 2], options);
      expect(expression.clause(4, "c")).toBe(
        `c.embedding OPERATOR(${prefix}${op}) $4::${prefix}vector`,
      );
      expect(expression.instanceKey()).not.toBe(
        build("embedding", [1, 2]).instanceKey(),
      );
    }
    expect(maxInnerProduct("v", [1], options).clause(1)).toBe(
      `(v OPERATOR(${prefix}<#>) $1::${prefix}vector) * -1`,
    );
    expect(() => l2Distance("v", [1], { schema: "" })).toThrow("schema");
    expect(() => l2Distance("v", [1], { schema: "a\0b" })).toThrow("schema");
  });

  test("qualifies nearest-neighbor fields, thresholds and ordering", () => {
    const options = { schema: "extensions", metric: "cosine" as const };
    const nearest = nearestNeighbor("v", [1], options);
    const data = buildQueryData({
      tableName: "chunks",
      fields: [
        nearest.field,
        { alias: "s", expression: cosineSimilarity("v", [1], options) },
      ],
      clause: withinDistance("v", [1], 0.4, options),
      orderby: [nearest.orderBy],
    });
    const distance = (idx: number) =>
      `v OPERATOR("extensions".<=>) $${idx}::"extensions".vector`;
    expect(data.query).toBe(
      `SELECT ${distance(1)} AS distance, 1 - (${distance(2)}) AS s FROM chunks WHERE ${distance(3)} < $4 ORDER BY ${distance(5)} ASC`,
    );
    expect(data.values).toEqual(["[1]", "[1]", "[1]", 0.4, "[1]"]);
  });

  test("index helpers produce shared-core metadata", () => {
    expect(
      HNSWIndex({
        name: "note_chunks_embedding_hnsw_idx",
        column: "embedding",
        metric: "cosine",
        m: 32,
        efConstruction: 96,
      }),
    ).toEqual({
      name: "note_chunks_embedding_hnsw_idx",
      columns: ["embedding"],
      indexType: "hnsw",
      ops: {
        embedding: "vector_cosine_ops",
      },
      indexParams: {
        m: 32,
        ef_construction: 96,
      },
      dbExtension: "vector",
      concurrently: undefined,
      where: undefined,
    });

    expect(
      IVFFlatIndex({
        name: "note_chunks_embedding_ivfflat_idx",
        column: "embedding",
        metric: "l2",
        lists: 128,
      }),
    ).toEqual({
      name: "note_chunks_embedding_ivfflat_idx",
      columns: ["embedding"],
      indexType: "ivfflat",
      ops: {
        embedding: "vector_l2_ops",
      },
      indexParams: {
        lists: 128,
      },
      dbExtension: "vector",
      concurrently: undefined,
      where: undefined,
    });
  });

  test("runtime handler exposes the core parser registration contract", () => {
    expect(pgvectorRuntimeHandler).toEqual({
      name: "vector",
      types: [
        {
          name: "vector",
          parse: parseVectorLiteral,
        },
      ],
    });
    expect(parseVectorLiteral("[4,5,6]")).toEqual([4, 5, 6]);
  });
});
