import type { IncomingMessage, ServerResponse } from "node:http";
import { GraphQLError, GraphQLScalarType, type GraphQLSchema } from "graphql";
import {
  startMultipart,
  Upload,
  uploadLimits,
  type UploadLimits,
} from "./multipart";
import { UploadError } from "./upload_map";

export type { FileUpload } from "./upload_file";
export type { UploadLimits } from "./multipart";

export interface GraphQLUploadExpressOptions extends UploadLimits {
  /** Also check mapped input paths against the schema before calling next. */
  schema?: GraphQLSchema;
}

export const GraphQLUpload = new GraphQLScalarType({
  name: "Upload",
  description: "The `Upload` scalar type represents a file upload.",
  parseValue(value) {
    if (!(value instanceof Upload)) {
      throw new GraphQLError("Upload value invalid.");
    }
    return value.promise;
  },
  parseLiteral() {
    throw new GraphQLError("Upload literal unsupported.");
  },
  serialize() {
    throw new GraphQLError("Upload serialization unsupported.");
  },
});

export function graphqlUploadExpress(
  options: GraphQLUploadExpressOptions = {},
) {
  const limits = uploadLimits(options);
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: (error?: unknown) => void,
  ) => {
    const type = req.headers["content-type"] ?? "";
    if (!/^multipart\/form-data(?:\s*;|$)/i.test(type)) {
      next();
      return;
    }
    try {
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        throw new UploadError("Expected POST", 405);
      }
      const session = startMultipart(
        () => req,
        type,
        req.headers["content-length"],
        req.headers["graphql-require-preflight"] as string | undefined,
        limits,
        options.schema,
      );
      const release = () => {
        res.off("finish", release);
        res.off("close", release);
        session.close().catch(next);
        if (!req.readableEnded) {
          req.resume();
        }
      };
      res.once("finish", release);
      res.once("close", release);
      Object.assign(req, { body: await session.operation });
      if (session.error) {
        throw session.error;
      }
    } catch (error) {
      req.resume();
      if (!(error instanceof UploadError)) {
        next(error);
      } else if (!res.destroyed && !res.headersSent) {
        res.writeHead(error.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ message: error.message }] }));
      }
      return;
    }
    next();
  };
}
