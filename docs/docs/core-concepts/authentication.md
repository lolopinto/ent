---
sidebar_position: 5
---

# Authentication

Ent uses the viewer on the request context to evaluate privacy rules. The examples show two ways to authenticate that viewer.

- [Simple](https://github.com/lolopinto/ent/blob/main/examples/simple/src/graphql/app.ts) registers a [JWT handler](https://github.com/lolopinto/ent/blob/main/examples/simple/src/graphql/jwt.ts) and calls `buildContext` for each GraphQL request.
- [RSVP](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/context/context.ts) builds its own request context. Its [login mutations](https://github.com/lolopinto/ent/blob/main/examples/ent-rsvp/backend/src/graphql/mutations/auth/auth.ts) distinguish organizers signing in with a password from guests following an invitation.

## AuthHandler

```ts
export type AuthViewer = Viewer | null;
export interface AuthHandler {
    authViewer(ctx: RequestContext): AuthViewer | Promise<AuthViewer>;
}
```

AuthHandler takes a [`RequestContext`](/docs/core-concepts/context#requestcontext) and returns a `Viewer` if that handler can successfully authenticate the Viewer. Otherwise, it returns `null`.

## registerAuthHandler

```ts
export declare function registerAuthHandler(name: string, auth: AuthHandler): Promise<void>;
```

Each `AuthHandler` should be registered via `registerAuthHandler`. You can register as many as you need as long as they have a unique name.

Note that `registerAuthHandler` should be called at the root of your application (presumably in the same file as your server such as `src/graphql/index.ts`). If your handler successfully authenticates a `Viewer`, that Viewer is returned as the `Viewer` in the `Context` returned by [`buildContext`](/docs/core-concepts/context#new-request).

## passport-integration

The optional [ent-passport package](https://github.com/lolopinto/ent/tree/main/ts/packages/ent-passport) supports both bearer tokens and cookie sessions. Its [integration tests](https://github.com/lolopinto/ent/blob/main/ts/packages/ent-passport/src/passport.test.ts) show complete examples of both flows, including a second authenticated request.

Choose the handler for your login flow. The snippets assume that the app has loaded and validated independent `jwtSecret` and `sessionSecret` values from its runtime configuration.

```ts title="src/graphql/index.ts"
// JWT. authenticate via Bearer token
registerAuthHandler(
  "jwtViewer",
  PassportStrategyHandler.jwtHandler({
    secretOrKey: jwtSecret,
    authOptions: {
      session: false,
    },
    loaderOptions: User.loaderOptions(),
  }),
);

// session based
app.use(
  session({
    secret: sessionSecret,
    saveUninitialized: false,
    resave: false,
  }),
);
app.use(passport.initialize());
// session and PassportAuthHandler for non-JWT flows
app.use(passport.session());
// authenticate via session
registerAuthHandler("sessionViewer", new PassportAuthHandler());

```

And the `Viewer` is authenticated in an endpoint with that same package via

```ts title="src/graphql/mutations/auth.ts"
  // non-JWT. session based
  const viewer = await useAndVerifyAuth(
    context,
    async () => {
      const data = await User.validateEmailPassword(
        input.emailAddress,
        input.password,
      );
      return data?.id;
    },
    User.loaderOptions(),
  );
  // return whatever you want to client

  // JWT
  const [viewer, token] = await useAndVerifyAuthJWT(
    context,
    async () => {
      const data = await User.validateEmailPassword(
        input.emailAddress,
        input.password,
      );
      return data?.id;
    },
    {
      secretOrKey: jwtSecret,
      signInOptions: {
        algorithm: "HS256",
        audience: "https://foo.com/website",
        issuer: "https://foo.com",
        expiresIn: "1h",
      },
    },
    User.loaderOptions(),
    // don't store this in session since we're using JWT here
    {
      session: false,
    },
  );
  // return whatever you want to client
```

## Custom auth without registerAuthHandler

If you want full control, you can skip `registerAuthHandler` and `buildContext` and instead return a custom `RequestContext` that performs auth directly. This can be useful when you want to own the request lifecycle or plug in custom auth flows.

### Shared context

```ts title="src/context/context.ts"
import { IncomingMessage, ServerResponse } from "http";
import { Ent, ID, RequestContext, Viewer, LoggedOutViewer } from "@snowtop/ent";

export class OurContext
  implements RequestContext<Viewer<Ent<any> | null, ID | null>>
{
  private viewer: Viewer<Ent<any> | null, ID | null>;

  constructor(
    public request: IncomingMessage,
    public response: ServerResponse,
  ) {
    this.viewer = new LoggedOutViewer();
    this.viewer.context = this;
  }

  async authViewer(viewer: Viewer<Ent<any> | null, ID | null>): Promise<void> {
    this.viewer = viewer;
  }

  async logout(): Promise<void> {
    this.viewer = new LoggedOutViewer();
  }

  getViewer(): Viewer<Ent<any> | null, ID | null> {
    return this.viewer;
  }

  // add createFromRequest below with your auth logic
  static async createFromRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<OurContext> {
    return new OurContext(request, response);
  }
}
```

### Passport-based createFromRequest

```ts title="src/context/context.ts"
import { PassportStrategyHandler } from "@snowtop/ent-passport";
import { User } from "src/ent";

export class OurContext {
  static async createFromRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<OurContext> {
    const handler = PassportStrategyHandler.jwtHandler({
      secretOrKey: jwtSecret,
      loaderOptions: User.loaderOptions(),
    });
    const ctx = new OurContext(request, response);
    const viewer = await handler.authViewer(ctx);
    if (viewer) {
      ctx.authViewer(viewer);
    }
    return ctx;
  }
}
```

### Non-passport createFromRequest

```ts title="src/context/context.ts"
import { IDViewer } from "@snowtop/ent";
import { User } from "src/ent";
import { getUserIDFromRequest } from "src/auth/get_user_id_from_request";

export class OurContext {
  static async createFromRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<OurContext> {
    const ctx = new OurContext(request, response);
    const userID = await getUserIDFromRequest(request);
    if (userID) {
      const viewer = new IDViewer(userID, { context: ctx });
      const ent = await User.load(viewer, userID);
      if (ent) {
        await ctx.authViewer(new IDViewer(userID, { context: ctx, ent }));
      }
    }
    return ctx;
  }
}
```

### Using the custom context

```ts title="src/graphql/index.ts"
import { OurContext } from "src/context/context";

// ...
contextFactory: async () => {
  return OurContext.createFromRequest(req, res);
},
```
