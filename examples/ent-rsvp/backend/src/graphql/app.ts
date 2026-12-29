import express from "express";
import {
  getGraphQLParameters,
  processRequest,
  sendResult,
  shouldRenderGraphiQL,
  renderGraphiQL,
} from "graphql-helix";
import cors, { CorsOptions, CorsOptionsDelegate } from "cors";
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import * as Sentry from "@sentry/node";
import * as Tracing from "@sentry/tracing";
import { DB } from "@snowtop/ent";
// this line fixes the issue by loading ent first but we need to do that consistently everywhere
import schema from "./generated/schema";
import { OurContext } from "#src/context/context";
import { createJWT } from "#src/context/jwt";

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const app = express();
  app.set("jwt", createJWT(env));
  if (env.SENTRY_DSN) {
    Sentry.init({
      dsn: env.SENTRY_DSN,
      tracesSampleRate: 1,
      environment: env.NODE_ENV || "development",
      integrations: [
        new Sentry.Integrations.Http({ tracing: true }),
        new Tracing.Integrations.Express({ app }),
      ],
    });
    app.use(Sentry.Handlers.requestHandler());
    app.use(Sentry.Handlers.tracingHandler());
  }
  app.use(express.json());

  app.disable("x-powered-by");

  const uploadOrigin =
    env.RSVP_WEB_ORIGIN ??
    (env.NODE_ENV === "production" ? undefined : "http://localhost:3000");
  const corsOptionsForRequest: CorsOptionsDelegate = function (req, callback) {
    const corsOptions: CorsOptions = {
      origin: req.headers.origin || "*",
      methods: ["POST", "OPTIONS", "GET", "DELETE", "PATCH"],
      allowedHeaders: [
        "Content-Type",
        "Content-Length",
        "Authorization",
        ...(uploadOrigin && req.headers.origin === uploadOrigin
          ? ["GraphQL-Require-Preflight"]
          : []),
        "Accept",
        "Accept-Encoding",
        "Accept-Language",
      ],
      maxAge: -1,
    };
    callback(null, corsOptions);
  };

  app.options("/graphql", cors(corsOptionsForRequest));

  const r = /(query|mutation) (\w+)/;
  app.use(
    "/graphql",
    cors(corsOptionsForRequest),
    graphqlUploadExpress({ schema }),
    async (req, res) => {
      if (shouldRenderGraphiQL(req)) {
        res.send(renderGraphiQL());
      } else {
        const { operationName, query, variables } = getGraphQLParameters(req);
        if (env.SENTRY_DSN && query) {
          const result = r.exec(query);
          if (result) {
            // set the query or mutation name as the sentry transaction name
            //https://docs.sentry.io/platforms/node/guides/express/enriching-events/transaction-name/
            Sentry.configureScope((scope) =>
              scope.setTransactionName(result[2]),
            );
          }
        }
        const result = await processRequest({
          operationName,
          query,
          variables,
          request: req,
          schema,
          contextFactory: () => OurContext.createFromRequest(req, res),
        });
        await sendResult(result, res);
      }
    },
  );

  app.get("/healthz", async (req, res) => {
    const pool = DB.getInstance().getPool();
    try {
      await pool.query("SELECT now()");
      res.sendStatus(200);
    } catch (err) {
      console.error("error sending health check", err);
      res.sendStatus(403);
    }
  });

  if (env.SENTRY_DSN) {
    app.use(Sentry.Handlers.errorHandler());
  }
  return app;
}
