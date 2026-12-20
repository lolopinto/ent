import express from "express";
import {
  getGraphQLParameters,
  processRequest,
  ExecutionContext,
  sendResult,
  shouldRenderGraphiQL,
  renderGraphiQL,
} from "graphql-helix";
import schema from "./generated/schema";
import passport from "passport";
import { ExtractJwt } from "passport-jwt";
import session from "express-session";
import { DB, ID, RequestContext } from "@snowtop/ent";
import { buildContext, registerAuthHandler } from "@snowtop/ent/auth";
import {
  PassportAuthHandler,
  PassportStrategyHandler,
} from "@snowtop/ent-passport";
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import { User } from "../ent";
import { ExampleViewer } from "../viewer/viewer";
import { getAuthConfig, getJWTSecret, setAppJWTSecret } from "./auth_config";

export function createApp(auth = getAuthConfig()) {
  const app = express();
  setAppJWTSecret(app, auth.jwtSecret);
  if (auth.trustedProxies.length) {
    // Express checks the peer address before honoring forwarded headers.
    app.set("trust proxy", auth.trustedProxies);
  }
  app.use(express.json());
  app.use(
    session({
      secret: auth.sessionSecret,
      cookie: {
        secure: auth.production ? true : "auto",
        httpOnly: true,
        sameSite: "lax",
      },
      saveUninitialized: false,
      resave: false,
    }),
  );
  app.use(passport.initialize());
  // session and PassportAuthHandler for non-JWT flows
  app.use(passport.session());

  registerAuthHandler("passportViewer", new PassportAuthHandler());
  registerAuthHandler(
    "jwtViewer",
    PassportStrategyHandler.jwtHandler({
      strategyOpts: {
        jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
        secretOrKeyProvider: (req, _token, done) =>
          done(null, getJWTSecret(req)),
      },
      authOptions: {
        session: false,
      },
      loaderOptions: User.loaderOptions(),
      reqToViewer: (context: RequestContext, id: ID) => {
        // this shows a custom way of handling auth
        // using `registerAuthHandler` + `reqToViewer` to create a custom viewer which is a subclass of `Viewer`
        // indicating developer has full control over the viewer
        return new ExampleViewer(id);
      },
    }),
  );

  app.use(
    "/graphql",
    graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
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
  app.get("/healthz", async (req, res, params) => {
    try {
      const pool = DB.getInstance().getPool();
      await pool.query("SELECT now()");
      res.sendStatus(200);
    } catch (err) {
      console.error("error sending health check", err);
      res.sendStatus(403);
    }
  });

  return app;
}
