import { once } from "node:events";
import { createServer } from "node:http";
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import { expectQueryFromRoot } from "./index";

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: "Query",
    fields: { hello: { type: GraphQLString, resolve: () => "world" } },
  }),
});
const config = { schema, args: {}, root: "hello" };

test("GraphQL requests use the IPv4 loopback listener", async () => {
  let address: string | undefined;
  await expectQueryFromRoot(
    {
      ...config,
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

test("mixed GraphQL and ordinary requests retain their listeners", async () => {
  const agent = await expectQueryFromRoot(
    {
      ...config,
      init(app) {
        app.get("/health", (_req, res) => res.sendStatus(200));
      },
    },
    ["", "world"],
  );
  await Promise.all([
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
    agent.get("/health").expect(200),
  ]);
});

test("GraphQL refuses an ambiguous caller-owned wildcard listener", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.end();
  });
  await once(server.listen(0, "0.0.0.0"), "listening");
  try {
    await expect(
      expectQueryFromRoot({ ...config, server }, ["", "world"]),
    ).rejects.toThrow("127.0.0.1");
    expect(requests).toBe(0);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
});
