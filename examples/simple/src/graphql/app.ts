import express from "express";
import {
  getGraphQLParameters,
  processRequest,
  sendResult,
  shouldRenderGraphiQL,
  renderGraphiQL,
} from "graphql-helix";
import schema from "./generated/schema";
import { DB } from "@snowtop/ent";
import { buildContext, registerAuthHandler } from "@snowtop/ent/auth";
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import { createJWT, jwtAuthHandler } from "./jwt";

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const app = express();
  app.set("jwt", createJWT(env));
  registerAuthHandler("jwtViewer", jwtAuthHandler);
  app.use(express.json());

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
          contextFactory: () => buildContext(req, res),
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
