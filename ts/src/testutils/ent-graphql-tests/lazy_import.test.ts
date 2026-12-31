// Keep this in a separate suite with no top-level import of the helper or setup.
test("the first import inside a test can run a stateless query", async () => {
  // Load GraphQL in the same module registry as the helper under resetModules.
  const { GraphQLObjectType, GraphQLSchema, GraphQLString } = await import(
    "graphql"
  );
  const { expectQueryFromRoot } = await import("./index.js");
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: { hello: { type: GraphQLString, resolve: () => "world" } },
    }),
  });
  await expectQueryFromRoot({ schema, args: {}, root: "hello" }, ["", "world"]);
});
