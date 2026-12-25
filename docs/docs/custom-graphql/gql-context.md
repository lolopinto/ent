---
sidebar_position: 6
---

# gqlContextType

Use `gqlContextType()` in the argument list of a [query](/docs/custom-graphql/custom-queries), [mutation](/docs/custom-graphql/custom-mutations) or [field](/docs/custom-graphql/gql-field) to receive the [context](/docs/core-concepts/context) for the current request. Ent passes it in the declared position. Clients never supply a context argument.

```ts
import type { Context } from "@snowtop/ent";
import { gqlContextType, gqlQuery } from "@snowtop/ent/graphql";

export class ViewerResolver {
  @gqlQuery({
    class: "ViewerResolver",
    name: "isLoggedIn",
    type: Boolean,
    args: [gqlContextType()],
  })
  isLoggedIn(context: Context): boolean {
    return context.getViewer().viewerID != null;
  }
}
```

The generated resolver calls `r.isLoggedIn(context)`. A client queries `{ isLoggedIn }` on either an Express or a Fetch endpoint.

## Migrating existing resolvers

Regenerate with `tsent codegen --write-all` and run your TypeScript checker. This is a **breaking TypeScript change**. Generated resolvers and field maps use `Context<TViewer>`, including inline code, connections and methods with `gqlContextType()`. The client-facing GraphQL schema stays the same.

1. Keep `gqlContextType()` in the decorator. Change handwritten resolver and helper parameters from `RequestContext` to `Context` if they only use `getViewer()` or the optional `cache`. Preserve any viewer type, for example `Context<ExampleViewer>`.
2. Check `src/graphql/resolvers/node_query_type.ts` even if you have never edited it. Ent writes this file once, so `--write-all` leaves it in place. Change the second type argument of `GraphQLFieldConfig` and the resolver's `context` parameter to `Context<YourViewer>` using your existing viewer type. Preserve any custom lookup logic.
3. Keep Node authentication handlers and helpers that require Node HTTP typed as `RequestContext`. Narrow the context before calling them. For login, check before validating credentials or consuming a one-time code.
4. Review inline `functionContents` for direct request access. Import the guard with `extraImports` and choose how the field should behave on a Fetch endpoint.

## Using Node HTTP

`isRequestContext` from `@snowtop/ent` checks for a Node `IncomingMessage`, a `ServerResponse` and callable `authViewer` and `logout` methods. It preserves the viewer type. It accepts the result of `buildContext(req, res)` and custom contexts that provide those Node objects and methods. Express-specific properties such as `request.app` still require their own check.

```ts
import { type Context, isRequestContext, type Viewer } from "@snowtop/ent";

async function login<TViewer extends Viewer>(
  context: Context<TViewer>,
  viewer: TViewer,
) {
  if (!isRequestContext(context)) {
    throw new Error("Login requires a Node HTTP request");
  }
  await context.authViewer(viewer);
}
```

A Fetch context has a web `Request` and fails this guard. Use the Fetch handler's `authenticate` callback for Fetch authentication. Existing Express middleware, Node authentication handlers and [multipart uploads](/docs/custom-graphql/file-uploads) can continue to use the Express endpoint.

For an inline query in `custom_graphql.json`, this field returns a fallback when Node HTTP is unavailable.

```json
{
  "name": "currentMethod",
  "fieldType": "ASYNC_FUNCTION",
  "resultType": "String",
  "extraImports": [{ "importPath": "@snowtop/ent", "import": "isRequestContext" }],
  "functionContents": "return isRequestContext(context) ? context.request.method ?? 'unknown' : 'unknown';"
}
```
