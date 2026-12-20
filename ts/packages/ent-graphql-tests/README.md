# GraphQL test listeners

`expectQueryFromRoot` and `expectMutation` use IPv4 loopback for local GraphQL requests. By default each request gets a temporary listener that closes even if an assertion fails. When concurrent queries share an unstarted HTTP server, the last query releases the listener.

## Reuse a session

Pass a factory to keep the same server and cookie jar available for GraphQL and ordinary HTTP requests. The helper binds the server before returning the agent.

```ts
const agent = await expectQueryFromRoot(
  { ...config, test: app => supertest.agent(app) },
  ["", "world"],
);
try {
  await Promise.all([
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
    agent.get("/health").expect(200),
  ]);
} finally {
  await cleanupGraphQLTestAgent(agent);
}
```

The helper registers suite cleanup when `afterAll` is available at import time. Bun can share a module across multiple test files. In that case register `afterAll(cleanupGraphQLTestAgents)` in each suite or in the Bun preload. Runners without teardown hooks should call `cleanupGraphQLTestAgent(agent)` explicitly. The existing `cleanupBunGraphQLTestAgent` name also works.

## Supply an external agent

When sharing an external server between Supertest and GraphQL, bind it before either request starts. Your test owns the listener and closes it after all requests finish.

```ts
import { once } from "node:events";
import { createServer } from "node:http";

const server = createServer(app);
await once(server.listen(0, "127.0.0.1"), "listening");
try {
  const agent = supertest.agent(server);
  await Promise.all([
    agent.get("/health").expect(200),
    expectQueryFromRoot({ ...config, test: agent }, ["", "world"]),
  ]);
} finally {
  server.close();
}
```

Supertest uses `127.0.0.1` for server objects. A wildcard or IPv6 listener can share a port with an unrelated IPv4 service on macOS. The helper rejects these bindings before sending the query. Clients configured with a URL keep their explicit endpoint.
