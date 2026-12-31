import "./setup";
import { once } from "node:events";
import { createServer, Server } from "node:http";
import express from "express";
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import supertest from "supertest";
import {
  cleanupGraphQLTestAgent,
  expectQueryFromRoot,
  queryRootConfig,
} from "./index";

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
  if (kind === "session") {
    expect(servers.size).toBe(1);
    for (const server of servers) {
      expect(server.listening).toBe(true);
    }
    await cleanupGraphQLTestAgent(agent);
    await cleanupGraphQLTestAgent(agent);
  }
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
      expectQueryFromRoot({ ...config, server: ipv6, test: supertest(ipv6) }, [
        "",
        "world",
      ]),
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
        expectQueryFromRoot({ ...config, bunTest: () => supertest(ipv6) }, [
          "",
          "world",
        ]),
      ).rejects.toThrow("loopback");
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
])("a fresh external agent on loopback handles mixed requests with %s first", async (first) => {
  const app = express();
  app.get("/health", (_req, res) => res.sendStatus(200));
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  const server = createServer(app);
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const agent = supertest.agent(server);
    const health = () => agent.get("/health").expect(200);
    const query = () =>
      expectQueryFromRoot({ ...config, test: agent }, ["", "world"]);
    const results = await Promise.all(
      first === "HTTP" ? [health(), query()] : [query(), health()],
    );
    expect(results[first === "HTTP" ? 1 : 0]).toBe(agent);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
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
    expectQueryFromRoot({ ...config, server, test: client }, ["", "world"]);
  await Promise.all([query(), query()]);
  expect(connections).toBe(2);
  expect(addresses).toEqual(["127.0.0.1", "127.0.0.1"]);
  expect(server.listening).toBe(false);
});

test("plain clients accept a matching loopback server or URL", async () => {
  const app = express();
  app.post("/graphql", (_req, res) => res.json({ data: { hello: "world" } }));
  const server = createServer(app);
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("missing IPv4 test listener");
    }
    for (const target of [server, `http://127.0.0.1:${address.port}`]) {
      const client = supertest(target);
      await expect(
        expectQueryFromRoot({ ...config, test: client }, ["", "world"]),
      ).rejects.toThrow(/server.*plain Supertest/i);
      await expectQueryFromRoot({ ...config, server: target, test: client }, [
        "",
        "world",
      ]);
      expect(server.listening).toBe(true);
    }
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

  test("mixed requests cannot bypass an Express server's header limit", async () => {
    const app = express();
    let graphqlRequests = 0;
    let connections = 0;
    app.get("/health", (_req, res) => res.sendStatus(200));
    app.post("/graphql", (_req, res) => {
      graphqlRequests++;
      res.json({ data: { hello: "world" } });
    });
    const server = createServer({ maxHeaderSize: 1024 }, app);
    server.on("connection", () => connections++);
    const agent = supertest.agent(server);
    const headers = { "x-large": "x".repeat(2048) };
    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      await Promise.all([
        agent.get("/health").expect(200),
        expect(
          expectQueryFromRoot({ ...config, test: agent, headers }, [
            "",
            "world",
          ]),
        ).rejects.toThrow("Content-Type"),
      ]);
      expect(graphqlRequests).toBe(0);
      expect(connections).toBe(2);
      expect(server.listening).toBe(true);
    } finally {
      server.close();
    }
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

test("a failed first query releases a factory session before returning", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "different" } }));
  });
  await expect(
    expectQueryFromRoot({ ...config, test: () => supertest.agent(server) }, [
      "",
      "world",
    ]),
  ).rejects.toThrow();
  expect(server.listening).toBe(false);
});

test("cleanup leaves a caller's prebound session server open", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const client = await expectQueryFromRoot(
      { ...config, test: () => supertest.agent(server) },
      ["", "world"],
    );
    await cleanupGraphQLTestAgent(client);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
});

if (!process.versions.bun) {
  test("a session factory wrapping the app preserves server settings", async () => {
    let server: Server | undefined;
    let connections = 0;
    const client = await expectQueryFromRoot(
      {
        ...config,
        test: (app) => {
          server = createServer({ maxHeaderSize: 1024 }, app);
          server.on("connection", () => connections++);
          return supertest.agent(server);
        },
      },
      ["", "world"],
    );
    try {
      const headers = { "x-large": "x".repeat(2048) };
      await expect(
        expectQueryFromRoot({ ...config, test: client, headers }, [
          "",
          "world",
        ]),
      ).rejects.toThrow("Content-Type");
      expect(connections).toBe(2);
    } finally {
      await cleanupGraphQLTestAgent(client);
    }
    expect(server?.listening).toBe(false);
  });
}

test("a failed listener startup cleans up and permits a retry", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { hello: "world" } }));
  });
  server.once("listening", () =>
    server.emit("error", new Error("startup failed")),
  );
  try {
    await expect(
      expectQueryFromRoot({ ...config, server }, ["", "world"]),
    ).rejects.toThrow("startup failed");
    expect(server.listening).toBe(false);
    await expectQueryFromRoot({ ...config, server, test: supertest(server) }, [
      "",
      "world",
    ]);
    expect(server.listening).toBe(false);
  } finally {
    if (server.listening) {
      server.close();
    }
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

test("a mismatched plain client never sends to a different server or URL", async () => {
  let requests = 0;
  const other = createServer((_req, res) => {
    requests++;
    res.end();
  });
  const server = createServer();
  await once(other.listen(0, "127.0.0.1"), "listening");
  try {
    const address = other.address();
    if (!address || typeof address === "string") {
      throw new Error("missing IPv4 test listener");
    }
    const url = `http://127.0.0.1:${address.port}`;
    for (const client of [supertest(other), supertest(url)]) {
      await expect(
        expectQueryFromRoot({ ...config, server, test: client }, ["", "world"]),
      ).rejects.toThrow("supplied loopback server or URL");
      await expect(
        expectQueryFromRoot({ ...config, test: client }, ["", "world"]),
      ).rejects.toThrow(/server.*plain Supertest/i);
      expect(server.listening).toBe(false);
      expect(other.listening).toBe(true);
    }
    const unstarted = createServer();
    await expect(
      expectQueryFromRoot({ ...config, server, test: supertest(unstarted) }, [
        "",
        "world",
      ]),
    ).rejects.toThrow("supplied loopback server or URL");
    expect(server.listening).toBe(false);
    expect(unstarted.listening).toBe(false);
    expect(requests).toBe(0);
  } finally {
    other.close();
  }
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

if (process.versions.bun) {
  test("a Bun URL client still accepts its original server", async () => {
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { hello: "world" } }));
    });
    const client = await expectQueryFromRoot(
      { ...config, server, bunTest: ({ url }) => supertest(url) },
      ["", "world"],
    );
    try {
      await expectQueryFromRoot({ ...config, server, test: client }, [
        "",
        "world",
      ]);
      await expect(
        expectQueryFromRoot(
          { ...config, server: createServer(), test: client },
          ["", "world"],
        ),
      ).rejects.toThrow("supplied loopback server or URL");
    } finally {
      await cleanupGraphQLTestAgent(client);
    }
    expect(server.listening).toBe(false);
  });
} else {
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
