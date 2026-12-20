import { once } from "node:events";
import { createServer, Server } from "node:http";
import express from "express";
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
])("%s agent uses loopback for concurrent queries", async (kind) => {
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

test.each([
  "default",
  "session",
])("%s agent mixes GraphQL and HTTP requests", async (kind) => {
  const cfg: queryRootConfig = {
    ...config,
    init(app) {
      app.get("/health", (_req, res) => res.sendStatus(200));
    },
  };
  if (kind === "session") {
    cfg.test = (app) => supertest.agent(app);
  }
  const agent = await expectQueryFromRoot(cfg, ["", "world"]);
  const query = () =>
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]);
  await Promise.all([query(), agent.get("/health").expect(200)]);
  await Promise.all([agent.get("/health").expect(200), query()]);
  await query();
});

test("a caller's IPv6 listener never directs GraphQL to an IPv4 peer", async () => {
  let received = 0;
  const ipv4 = createServer((_req, res) => {
    received++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  const ipv6 = createServer((_req, res) => res.end("IPv6"));
  await once(ipv4.listen(0, "127.0.0.1"), "listening");
  try {
    const address = ipv4.address();
    if (!address || typeof address === "string") {
      throw new Error("missing IPv4 test listener");
    }
    await once(ipv6.listen(address.port, "::1"), "listening");
    const options = { ...config, server: ipv6 };
    await expect(
      expectQueryFromRoot({ ...config, test: supertest(ipv6) }, ["", "world"]),
    ).rejects.toThrow("127.0.0.1");
    await expect(expectQueryFromRoot(options, ["", "world"])).rejects.toThrow(
      "127.0.0.1",
    );
    await expect(
      expectQueryFromRoot({ ...config, test: supertest.agent(ipv6) }, [
        "",
        "world",
      ]),
    ).rejects.toThrow("127.0.0.1");
    if (process.versions.bun) {
      await expect(
        expectQueryFromRoot(
          {
            ...options,
            bunTest() {
              throw new Error(
                "called Bun factory with an incompatible address",
              );
            },
          },
          ["", "world"],
        ),
      ).rejects.toThrow("127.0.0.1");
    }
    expect(received).toBe(0);
    expect(ipv6.listening).toBe(true);
  } finally {
    ipv6.close();
    ipv4.close();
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

test.each([
  "HTTP",
  "GraphQL",
])("a fresh external agent handles mixed requests with %s first", async (first) => {
  const app = express();
  app.get("/health", (_req, res) => res.sendStatus(200));
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  const agent = supertest.agent(app);
  const health = () => agent.get("/health").expect(200);
  const query = () =>
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]);
  const results = await Promise.all(
    first === "HTTP" ? [health(), query()] : [query(), health()],
  );
  expect(results[first === "HTTP" ? 1 : 0]).toBe(agent);
});

if (!process.versions.bun) {
  test("the supplied Node server enforces its header limit", async () => {
    let requests = 0;
    const server = createServer({ maxHeaderSize: 1024 }, (_req, res) => {
      requests++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { hello: "world" } }));
    });
    const headers = { "x-large": "x".repeat(2048) };
    await expect(
      expectQueryFromRoot({ ...config, server, headers }, ["", "world"]),
    ).rejects.toThrow("Content-Type");
    expect(requests).toBe(0);
    expect(server.listening).toBe(false);
  });
}

test.each([
  "plain",
  "session",
])("an external %s client shares the supplied server for concurrent queries", async (kind) => {
  const app = express();
  const addresses: (string | undefined)[] = [];
  app.post("/graphql", (req, res) => {
    addresses.push(req.socket.localAddress);
    res.json({ data: { hello: "world" } });
  });
  const server = createServer(app);
  let connections = 0;
  server.on("connection", () => connections++);
  const client = kind === "plain" ? supertest(server) : supertest.agent(server);
  const query = () =>
    expectQueryFromRoot({ ...config, test: client }, ["", "world"]);
  await Promise.all([query(), query()]);
  expect(connections).toBe(2);
  expect(addresses).toEqual(["127.0.0.1", "127.0.0.1"]);
  expect(server.listening).toBe(false);
});

test("plain clients accept an Express app, a loopback server or an explicit URL", async () => {
  const app = express();
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  await expectQueryFromRoot({ ...config, test: supertest(app) }, ["", "world"]);
  const server = createServer(app);
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("missing IPv4 test listener");
    }
    for (const client of [
      supertest(server),
      supertest(`http://127.0.0.1:${address.port}`),
    ]) {
      await expectQueryFromRoot({ ...config, test: client }, ["", "world"]);
      expect(server.listening).toBe(true);
    }
  } finally {
    server.close();
  }
});
