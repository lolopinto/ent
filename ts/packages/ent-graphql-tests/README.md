# GraphQL test listeners

`expectQueryFromRoot` and `expectMutation` use IPv4 loopback for local GraphQL requests. By default each request gets a temporary listener that closes even if an assertion fails. When concurrent queries share an unstarted HTTP server, the last query releases the listener. If the server closes during startup, pending queries reject and a later query can retry.

## Reuse a session

For ordinary HTTP requests such as `client.get("/health")`, use a session factory or a server already listening on `127.0.0.1`. Direct HTTP calls on the default client otherwise let Supertest start a wildcard listener. A session factory keeps the same server and cookie jar available for both kinds of requests. The helper binds the server before returning the agent.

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

When reusing a factory session, omit `server` or pass the original Express app. A different app is rejected before dispatch, even if the factory wrapped the original app in a custom HTTP server.

## Suite cleanup

The main module can be imported inside a test. To close factory-created sessions automatically, load the setup entry point when Jest defines the suite. The hook also closes sessions created after `jest.resetModules()` or with `resetModules: true`.

```js
// jest.config.js
module.exports = {
  setupFilesAfterEnv: ["jest-expect-message", "@snowtop/ent-graphql-tests/dist/setup"],
};
```

You can also register `afterAll(cleanupGraphQLTestAgents)` in a suite or a Bun preload. Without a teardown hook, call `cleanupGraphQLTestAgent(agent)` explicitly. The existing `cleanupBunGraphQLTestAgent` name also works.

## Supply a plain Supertest client

On first use, pass the same HTTP server or URL to `server` and `supertest`, including when the server is already listening. A plain client hides its target until request construction, which can itself start a listener. The helper rejects a missing target before constructing the first request. After a successful query, you can reuse the returned client without `server`. A conflicting server or URL is rejected before dispatch, including for plain clients created by the helper.

```ts
import { createServer } from "node:http";

const server = createServer(app);
const client = await expectQueryFromRoot(
  { ...config, server, test: supertest(server) },
  ["", "world"],
);
await expectQueryFromRoot({ ...config, test: client }, ["", "world"]);
```

For an Express app alone, use `server: app` and omit `test`. For a custom transport, create the server explicitly. For example, use `http2.createServer(handler)` with `supertest(server, { http2: true })`.

## Supply an external agent

If you created the agent outside the helper, an Express app supplied as `server` must be a direct request handler on the agent’s HTTP server. For a wrapped handler, omit `server` or pass the HTTP server itself.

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
