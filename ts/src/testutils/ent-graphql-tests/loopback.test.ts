import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import { expectQueryFromRoot } from "./index";

test("GraphQL requests use the IPv4 loopback listener", async () => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: { hello: { type: GraphQLString, resolve: () => "world" } },
    }),
  });
  let address: string | undefined;
  await expectQueryFromRoot(
    {
      schema,
      args: {},
      root: "hello",
      init(app) {
        app.use((req, _res, next) => {
          address = req.socket.localAddress;
          next();
        });
      },
    },
    ["", "world"],
  );
  expect(address).toBe("127.0.0.1");
});
