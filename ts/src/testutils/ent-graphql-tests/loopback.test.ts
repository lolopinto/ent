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

test.each([
  "default",
  "session",
])("%s client mixes GraphQL and HTTP on loopback", async (kind) => {
  const app = express();
  const server = createServer(app);
  const bindings: string[] = [];
  app.use((_req, _res, next) => {
    const address = server.address();
    if (address && typeof address !== "string") {
      bindings.push(address.address);
    }
    next();
  });
  app.get("/health", (_req, res) => res.sendStatus(200));
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));

  // The default client leaves ordinary HTTP requests to Supertest. Give it a
  // prebound server. A session factory keeps the helper's listener open.
  if (kind === "default") {
    await once(server.listen(0, "127.0.0.1"), "listening");
  }
  try {
    const agent = await expectQueryFromRoot(
      {
        ...config,
        server,
        test: kind === "session" ? () => supertest.agent(server) : undefined,
      },
      ["", "world"],
    );
    const query = () =>
      expectQueryFromRoot({ ...config, test: agent }, ["", "world"]);
    const health = () => agent.get("/health").expect(200);
    await Promise.all([query(), health()]);
    await Promise.all([health(), query()]);
    await query();
    expect(bindings).toEqual(Array(6).fill("127.0.0.1"));
    await cleanupGraphQLTestAgent(agent);
    expect(server.listening).toBe(kind === "default");
  } finally {
    if (server.listening) {
      server.close();
    }
  }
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

test.each([
  "factory",
  "wrapped",
  "external",
])("%s sessions accept only their original Express app", async (kind) => {
  const requests: string[] = [];
  const createApp = (name: string) => {
    const app = express();
    app.post("/graphql", (_req, res) => {
      requests.push(name);
      res.json({ data: { hello: "world" } });
    });
    return app;
  };
  const original = createApp("original");
  const other = createApp("other");
  const factory = (app: typeof original) => {
    if (kind === "wrapped") {
      // The server exposes only the wrapper as its request listener.
      return supertest.agent(createServer((req, res) => app(req, res)));
    }
    return supertest.agent(app);
  };
  const agent = await expectQueryFromRoot(
    {
      ...config,
      server: original,
      test: kind === "external" ? supertest.agent(original) : factory,
    },
    ["", "world"],
  );
  try {
    const query = (server?: typeof original) =>
      expectQueryFromRoot({ ...config, server, test: agent }, ["", "world"]);
    await expect(query(other)).rejects.toThrow(
      "supplied loopback server or URL",
    );
    expect(requests).toEqual(["original"]);
    expect(await query(original)).toBe(agent);
    expect(await query()).toBe(agent);
    expect(requests).toEqual(["original", "original", "original"]);
  } finally {
    await cleanupGraphQLTestAgent(agent);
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
  ["external", "server"],
  ["external", "URL"],
  ["helper", "server"],
  ["helper", "URL"],
  ["session", "server"],
  ["session", "URL"],
])("a returned %s client retains its %s and rejects conflicts", async (source, kind) => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  try {
    let target: Server | string = server;
    let conflict: Server | string = createServer();
    if (kind === "URL") {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("missing IPv4 test listener");
      }
      target = `http://127.0.0.1:${address.port}`;
      conflict = `${target}/other`;
    }
    let test: supertest.Agent | undefined;
    if (source === "external") {
      test = supertest(target);
    } else if (source === "session") {
      test = supertest.agent(target);
    }
    const client = await expectQueryFromRoot(
      { ...config, server: target, test },
      ["", "world"],
    );
    if (test) {
      expect(client).toBe(test);
    }
    expect(server.listening).toBe(kind === "URL");
    await expectQueryFromRoot({ ...config, test: client }, ["", "world"]);
    await expect(
      expectQueryFromRoot({ ...config, server: conflict, test: client }, [
        "",
        "world",
      ]),
    ).rejects.toThrow("supplied loopback server or URL");
    expect(requests).toBe(2);
    expect(server.listening).toBe(kind === "URL");
  } finally {
    if (server.listening) {
      server.close();
    }
  }
});

if (!process.versions.bun) {
  // On Node the loopback bind is asynchronous. A mismatched plain client can
  // start and close a wildcard listener while other queries await that bind.
  test("closing a pending bind rejects all waiters and permits a retry", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { hello: "world" } }));
    });
    const other = createServer();
    await once(other.listen(0, "127.0.0.1"), "listening");
    const query = () =>
      expectQueryFromRoot({ ...config, server }, ["", "world"]);
    const listenerCounts = () =>
      ["listening", "error", "close"].map((name) => server.listenerCount(name));
    const before = listenerCounts();
    const mismatchedQuery = async () => {
      try {
        await expect(
          expectQueryFromRoot(
            { ...config, server: other, test: supertest(server) },
            ["", "world"],
          ),
        ).rejects.toThrow("supplied loopback server or URL");
        expect(other.listening).toBe(true);
      } finally {
        other.close();
      }
    };
    try {
      await Promise.all([
        expect(query()).rejects.toThrow("closed before listening"),
        expect(query()).rejects.toThrow("closed before listening"),
        mismatchedQuery(),
      ]);
      expect(listenerCounts()).toEqual(before);
      expect(requests).toBe(0);
      expect(server.listening).toBe(false);
      await query();
      expect(requests).toBe(1);
      expect(server.listening).toBe(false);
    } finally {
      if (server.listening) {
        server.close();
      }
    }
  });

  let resetServer: Server | undefined;
  test("suite teardown finds sessions created after Jest resets modules", async () => {
    jest.resetModules();
    const reloaded = await import("./index.js");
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
