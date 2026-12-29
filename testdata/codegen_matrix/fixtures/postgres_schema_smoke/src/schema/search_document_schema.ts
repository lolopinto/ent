import {
  ActionOperation,
  ConstraintType,
  DateType,
  DateListType,
  IntegerListType,
  StructType,
  StructTypeAsList,
  EnumType,
  EnumListType,
  EntSchema,
  StringType,
  TimestamptzType,
} from "@snowtop/ent/schema";

function citext(storageKey: string, unique = false) {
  const field = StringType({ storageKey, unique });
  field.type.postgresType = "citext";
  field.type.dbExtension = "citext";
  return field;
}

const SearchDocumentSchema = new EntSchema({
  tableName: "matrix_pg_search_documents",
  fields: {
    handle: citext("document_handle", true),
    slug: citext("document_slug"),
    alias: citext("document_alias"),
    title: StringType({ unique: true }),
    publishedOn: DateType({ serverDefault: new Date("2024-01-02T12:00:00Z") }),
    reviewDates: DateListType({ nullable: true, nullableContents: true }),
    tags: EnumListType({
      tsType: "Tag",
      values: ["ONE", "TWO"],
      nullable: true,
      nullableContents: true,
    }),
    ranks: IntegerListType({ serverDefault: [] }),
    lookup: StructType({
      tsType: "DocumentLookup",
      storageKey: "lookup_key",
      nullable: true,
      unique: true,
      fields: { externalId: StringType() },
    }),
    prefs: StructType({
      tsType: "DocumentPrefs",
      serverDefault: { theme: "light" },
      fields: {
        theme: StringType(),
        note: StringType({ nullable: true }),
        detail: StructType({
          tsType: "DocumentDetail",
          nullable: true,
          fields: { text: StringType() },
        }),
        history: StructTypeAsList({
          tsType: "DocumentRevision",
          nullable: true,
          fields: {
            title: StringType(),
            author: StructType({
              tsType: "RevisionAuthor",
              nullable: true,
              fields: { fullName: StringType() },
            }),
          },
        }),
      },
    }),
    body: StringType({
      nullable: true,
    }),
    category: EnumType({
      // The generated convertList function must coexist with the runtime helper.
      tsType: "List",
      values: ["general", "featured"],
      serverDefault: "general",
    }),
    publishedAt: TimestamptzType(),
  },
  constraints: [
    {
      name: "matrix_pg_category_slug_key",
      type: ConstraintType.Unique,
      columns: ["category", "slug"],
    },
  ],
  indices: [
    {
      name: "matrix_pg_category_alias_idx",
      unique: true,
      columns: ["category", "alias"],
    },
    {
      name: "matrix_pg_search_documents_title_pattern_idx",
      columns: ["title"],
      indexType: "btree",
      ops: {
        title: "text_pattern_ops",
      },
      indexParams: {
        fillfactor: 70,
      },
      where: "title IS NOT NULL",
    },
  ],
  actions: [
    { operation: ActionOperation.Create },
    { operation: ActionOperation.Edit, transactionScope: "serializable" },
    { operation: ActionOperation.Delete },
  ],
});

export default SearchDocumentSchema;
