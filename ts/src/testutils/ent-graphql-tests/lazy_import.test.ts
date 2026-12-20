import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";

// Keep this in a separate suite with no top-level import of the helper or setup.
test("the first import inside a test can run a stateless query", async () => {
  const { expectQueryFromRoot } = await import("./index");
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: { hello: { type: GraphQLString, resolve: () => "world" } },
    }),
  });
  await expectQueryFromRoot({ schema, args: {}, root: "hello" }, ["", "world"]);
});
