---
sidebar_position: 2
---

# Context

A `Context` carries the current viewer and an optional cache. Generated GraphQL resolvers use this interface on Express and Fetch.

```ts
export interface Context<TViewer extends Viewer = Viewer> {
  getViewer(): TViewer;
  cache?: cache;
}
```

Use `getViewer()` to access the [`Viewer`](/docs/core-concepts/viewer). See [context caching](/docs/core-concepts/context-caching) for how `cache` works.

## RequestContext

`buildContext(req, res)` returns a `RequestContext` for Node HTTP. In a GraphQL resolver, use [`isRequestContext(context)`](/docs/custom-graphql/gql-context#using-node-http) before accessing the Node request, response or authentication methods. A context created by `buildFetchContext` uses the web Request API.

```ts
export interface RequestContext<TViewer extends Viewer = Viewer>
  extends Context<TViewer> {
  authViewer(viewer: TViewer): Promise<void>;
  logout(): Promise<void>;
  request: IncomingMessage;
  response: ServerResponse;
}
```

### authViewer

`authViewer` is used to change who the currently logged in `Viewer` is. It's called by the built-in [auth](/docs/core-concepts/authentication) to change the viewer from the previous one - often the [LoggedOutViewer](/docs/core-concepts/viewer#loggedoutviewer) - to the newly logged in `Viewer`.

### logout

Changes the viewer to the [LoggedOutViewer](/docs/core-concepts/viewer#loggedoutviewer).

### request

Instance of HTTP [Request](https://nodejs.org/api/http.html#http_class_http_incomingmessage) object.

### response

Instance of HTTP [Response](https://nodejs.org/api/http.html#http_class_http_serverresponse) object.

## New Request

It's highly recommended that a new `Context` is created for each new request. The framework comes with a helper method `buildContext` which helps with this. It takes the `request` and `response` above and returns a new [`RequestContext`](#requestcontext). It calls into the [auth](/docs/core-concepts/authentication) system to ensure the right `Viewer` is returned.

Since we implement [context-caching](/docs/core-concepts/context-caching), we want to make sure that any data cached in one request is not inadvertently served incorrectly in a different request.

The default generated GraphQL handler helps with that:

```ts title="src/graphql/index.ts"
//...
app.use(
  "/graphql",
  async (req, res) => {
    if (shouldRenderGraphiQL(req)) {
      res.send(renderGraphiQL());
    } else {
      const { operationName, query, variables } = getGraphQLParameters(req);
      const result = await processRequest({
        operationName,
        query,
        variables,
        request: req,
        schema,
        contextFactory: async (executionContext: ExecutionContext) => {
          return buildContext(req, res);
        },
      });
      await sendResult(result, res);
    }
  },
);
```

This is an [express](https://github.com/expressjs/express) handler which uses a few methods from [graphql-helix](https://github.com/contra/graphql-helix), builds the `context` via `buildContext` and that context is passed all the way down to each GraphQL resolver.

All of the above can be overriden or changed as needed if your needs are more complicated. The `src/graphql/index.ts` file is generated only once.
