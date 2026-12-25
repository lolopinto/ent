import { GraphQLObjectType, GraphQLSchema, GraphQLString } from "graphql";
import { IDViewer, LoggedOutViewer } from "../core/viewer";
import { buildFetchContext } from "../auth";
import { createGraphQLFetchHandler } from "./index";

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: "Query",
    fields: {
      who: {
        type: GraphQLString,
        args: { prefix: { type: GraphQLString } },
        resolve: (_root, { prefix }, ctx) => {
          ctx.responseHeaders.set(
            "x-request-id",
            ctx.request.headers.get("x-id"),
          );
          ctx.responseHeaders.append("set-cookie", "b=2; HttpOnly");
          return prefix + (ctx.getViewer().viewerID ?? "guest");
        },
      },
    },
  }),
});

function post(body: string, contentType = "application/json; charset=utf-8") {
  return new Request("http://localhost/graphql", {
    method: "POST",
    body,
    headers: { "content-type": contentType, "x-id": "example" },
  });
}

test("Fetch context isolates caches and logout restores its anonymous viewer", async () => {
  const a = await buildFetchContext(post("{}"));
  const b = await buildFetchContext(post("{}"));
  expect(a.cache).toBeDefined();
  expect(a.cache).not.toBe(b.cache);
  const guest = a.getViewer();
  expect(guest).toBeInstanceOf(LoggedOutViewer);
  expect(guest.context).toBe(a);
  await a.authViewer(new IDViewer("member", { context: a }));
  expect(a.getViewer().viewerID).toBe("member");
  expect(b.getViewer().viewerID).toBeNull();
  await a.logout();
  expect(a.getViewer()).toBe(guest);
});

test("Fetch GraphQL passes viewer, variables, selected operation, headers and cookies", async () => {
  const handle = createGraphQLFetchHandler({
    schema,
    async authenticate(ctx) {
      ctx.responseHeaders.append("set-cookie", "a=1; HttpOnly");
      return new IDViewer("member", { context: ctx });
    },
  });
  const response = await handle(
    post(
      JSON.stringify({
        query: "query Ignored { who } query Me($p: String) { who(prefix: $p) }",
        operationName: "Me",
        variables: { p: "hello " },
      }),
    ),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("x-request-id")).toBe("example");
  expect(response.headers.getSetCookie()).toEqual([
    "a=1; HttpOnly",
    "b=2; HttpOnly",
  ]);
  expect(await response.json()).toEqual({ data: { who: "hello member" } });
});

test("rejects invalid envelopes before running authentication", async () => {
  let calls = 0;
  const handle = createGraphQLFetchHandler({
    schema,
    authenticate: () => {
      calls++;
      return null;
    },
  });
  const get = await handle(new Request("http://localhost/graphql"));
  expect(get.status).toBe(405);
  expect(get.headers.get("allow")).toBe("POST");
  expect((await handle(post("{}", "text/plain"))).status).toBe(415);
  for (const body of [
    "{",
    "null",
    "[]",
    "{}",
    '{"query":"{who}","variables":[]}',
    '{"query":"{who}","operationName":1}',
  ]) {
    expect((await handle(post(body))).status).toBe(400);
  }
  expect(calls).toBe(0);
});
