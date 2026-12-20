import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import supertest from "supertest";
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
    await expect(
      expectQueryFromRoot({ ...config, test: supertest(server) }, [
        "",
        "world",
      ]),
    ).rejects.toThrow("127.0.0.1");
    expect(requests).toBe(0);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
});

test("the supplied HTTP server runs its connection hooks and owns the request", async () => {
  let connections = 0;
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  server.on("connection", () => connections++);
  await expectQueryFromRoot({ ...config, server }, ["", "world"]);
  expect(connections).toBe(1);
  expect(server.listening).toBe(false);
});

test("an external agent can start with a health request and a GraphQL query", async () => {
  const app = express();
  app.get("/health", (_req, res) => res.sendStatus(200));
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  const agent = supertest.agent(app);
  const [, result] = await Promise.all([
    agent.get("/health").expect(200),
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
  ]);
  expect(result).toBe(agent);
});
