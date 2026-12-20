import "./setup";
import { once } from "node:events";
import { createServer, Server } from "node:http";
import express from "express";
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import supertest from "supertest";
import { cleanupGraphQLTestAgent, expectQueryFromRoot } from "./index";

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
      expectQueryFromRoot({ ...config, server, test: supertest(server) }, [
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

test("an external agent on loopback can start with a health request and a GraphQL query", async () => {
  const app = express();
  app.get("/health", (_req, res) => res.sendStatus(200));
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  const server = createServer(app);
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const agent = supertest.agent(server);
    const [, result] = await Promise.all([
      agent.get("/health").expect(200),
      expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
    ]);
    expect(result).toBe(agent);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
});

test("two plain clients can share one server without leaking a listener", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  const clients = [supertest(server), supertest(server)];
  try {
    const results = await Promise.allSettled(
      clients.map((test) =>
        expectQueryFromRoot({ ...config, server, test }, ["", "world"]),
      ),
    );
    expect(server.listening).toBe(false);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  } finally {
    if (server.listening) {
      server.close();
    }
  }
});

test("a session agent supports an HTTP request started one promise later", async () => {
  const agent = await expectQueryFromRoot(
    {
      ...config,
      init(app) {
        app.get("/health", (_req, res) => res.sendStatus(200));
      },
      test: (app) => supertest.agent(app),
    },
    ["", "world"],
  );
  await Promise.all([
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
    Promise.resolve().then(() => agent.get("/health").expect(200)),
  ]);
  await cleanupGraphQLTestAgent(agent);
});

test("a wildcard session agent cannot bypass the supplied Express server", async () => {
  let requests = 0;
  const app = express();
  app.post("/graphql", (_req, res) => {
    requests++;
    res.json({ data: { hello: "world" } });
  });
  const server = createServer(app);
  await once(server.listen(0), "listening");
  try {
    await expect(
      expectQueryFromRoot({ ...config, test: supertest.agent(server) }, [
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

if (!process.versions.bun) {
  test("a plain HTTP/2 client keeps its transport", async () => {
    let version: string | undefined;
    const { createServer } = await import("node:http2");
    const server = createServer((req, res) => {
      version = req.httpVersion;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { hello: "world" } }));
    });
    const client = supertest(server, { http2: true });
    await expectQueryFromRoot({ ...config, server, test: client }, [
      "",
      "world",
    ]);
    expect(server.listening).toBe(false);
    expect(version).toBe("2.0");
  });
}

let suiteServer: Server | undefined;
test("a factory session stays on its original server until suite teardown", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  suiteServer = server;
  const client = await expectQueryFromRoot(
    {
      ...config,
      test: () => supertest.agent(server),
    },
    ["", "world"],
  );
  const address = server.address();
  expect(address).toMatchObject({ address: "127.0.0.1" });
  await client.get("/health").expect(200);
  expect(server.address()).toEqual(address);
});
afterAll(() => {
  if (suiteServer) {
    expect(suiteServer.listening).toBe(false);
  }
});

test("a plain client's server stays initialized until the query completes", async () => {
  const events: string[] = [];
  let data: string | null = "world";
  const server = createServer((_req, res) => {
    events.push("request");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: data } }));
  });
  server.on("listening", () => events.push("listening"));
  server.on("close", () => {
    events.push("close");
    data = null;
  });
  const client = supertest(server);
  await expectQueryFromRoot({ ...config, server, test: client }, ["", "world"]);
  expect(events).toEqual(["listening", "request", "close"]);
  expect(server.listening).toBe(false);
});

test("a plain client without a target fails before starting its server", async () => {
  const server = createServer((_req, res) => res.end());
  const events: string[] = [];
  server.on("listening", () => events.push("listening"));
  server.on("close", () => events.push("close"));
  await expect(
    expectQueryFromRoot({ ...config, test: supertest(server) }, ["", "world"]),
  ).rejects.toThrow(/server.*plain Supertest/i);
  expect(events).toEqual([]);
  expect(server.listening).toBe(false);
});

test.each([
  "server",
  "URL",
])("a returned plain client retains its validated %s", async (kind) => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  try {
    let target: Server | string = server;
    if (kind === "URL") {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("missing IPv4 test listener");
      }
      target = `http://127.0.0.1:${address.port}`;
    }
    const plain = supertest(target);
    const client = await expectQueryFromRoot(
      { ...config, server: target, test: plain },
      ["", "world"],
    );
    expect(client).toBe(plain);
    expect(server.listening).toBe(kind === "URL");
    await expectQueryFromRoot({ ...config, test: client }, ["", "world"]);
    await expect(
      expectQueryFromRoot(
        { ...config, server: "http://127.0.0.1:1", test: client },
        ["", "world"],
      ),
    ).rejects.toThrow("supplied loopback server or URL");
    expect(server.listening).toBe(kind === "URL");
  } finally {
    if (server.listening) {
      server.close();
    }
  }
});

if (!process.versions.bun) {
  let resetServer: Server | undefined;
  test("suite teardown finds sessions created after Jest resets modules", async () => {
    jest.resetModules();
    const reloaded = await import("./index");
    expect(reloaded.expectQueryFromRoot).not.toBe(expectQueryFromRoot);
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { hello: "world" } }));
    });
    resetServer = server;
    await reloaded.expectQueryFromRoot(
      { ...config, test: () => supertest.agent(server) },
      ["", "world"],
    );
    expect(server.listening).toBe(true);
  });

  // The setup entry point registered its hook before the module reset.
  afterAll(() => {
    if (resetServer?.listening) {
      resetServer.close();
      throw new Error(
        "Suite teardown left a session open after jest.resetModules()",
      );
    }
  });
}
