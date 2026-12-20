import { once } from "node:events";
import { createServer, Server } from "node:http";
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import supertest from "supertest";
import { expectQueryFromRoot, queryRootConfig } from "./index";

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: "Query",
    fields: { hello: { type: GraphQLString, resolve: () => "world" } },
  }),
});
const config = { schema, args: {}, root: "hello" };

test.each([
  "default",
  "session",
])("%s agent shares loopback across concurrent queries", async (kind) => {
  const bindings: string[] = [];
  const servers = new Set<Server>();
  const cookies: (string | undefined)[] = [];
  const cfg: queryRootConfig = {
    ...config,
    init(app) {
      app.use((req, res, next) => {
        const { server } = req.socket as typeof req.socket & { server: Server };
        const address = server.address();
        servers.add(server);
        if (address && typeof address !== "string") {
          bindings.push(address.address);
        }
        cookies.push(req.headers.cookie);
        res.cookie("session", "abc");
        next();
      });
    },
  };
  if (kind === "session") {
    cfg.test = (app) => supertest.agent(app);
  }

  const agent = await expectQueryFromRoot(cfg, ["", "world"]);
  const query = () =>
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]);
  const results = await Promise.all([query(), query()]);
  for (const result of results) {
    expect(result).toBe(agent);
  }
  expect(bindings).toEqual(["127.0.0.1", "127.0.0.1", "127.0.0.1"]);
  const cookie = kind === "session" ? "session=abc" : undefined;
  expect(cookies).toEqual([undefined, cookie, cookie]);
  for (const server of servers) {
    expect(server.listening).toBe(false);
  }
});

test("a caller's listening server stays open after a failed request", async () => {
  const server = createServer((_req, res) => res.end("no JSON"));
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    await expect(
      expectQueryFromRoot({ ...config, server }, ["", "world"]),
    ).rejects.toThrow("Content-Type");
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
});

test("a temporary listener closes even when building the request fails", async () => {
  const server = createServer();
  const headers = {
    get broken(): string {
      throw new Error("cannot build header");
    },
  };
  await expect(
    expectQueryFromRoot({ ...config, server, headers }, ["", "world"]),
  ).rejects.toThrow("cannot build header");
  expect(server.listening).toBe(false);
});
