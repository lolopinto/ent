import { Readable } from "node:stream";
import { graphql, type GraphQLSchema } from "graphql";
import { buildFetchContext, type FetchAuthenticator } from "../auth";
import { startMultipart, uploadLimits, type UploadLimits } from "./multipart";
import { UploadError, type GraphQLOperation } from "./upload_map";

export interface GraphQLFetchOptions {
  schema: GraphQLSchema;
  authenticate?: FetchAuthenticator;
  /** Enable multipart POST requests. Omit to accept JSON only. */
  uploads?: UploadLimits;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function jsonOperation(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  if (
    !isObject(body) ||
    typeof body.query !== "string" ||
    !body.query.trim() ||
    (body.operationName != null && typeof body.operationName !== "string") ||
    (body.variables != null && !isObject(body.variables))
  ) {
    return null;
  }
  return {
    query: body.query,
    operationName: body.operationName,
    variables: body.variables ?? {},
  };
}

function multipartInput(request: Request, contentType: string) {
  const body = request.body;
  if (!body || request.signal.aborted) {
    throw new UploadError("Missing multipart body");
  }
  // Undici 7.20.0–7.30.1 eagerly encodes native FormData and keeps enqueueing
  // after cancellation, crashing Node. Isolate just that encoder from cancel.
  if (
    /^7\.(2\d\.\d+|30\.[01])$/.test(process.versions.undici ?? "") &&
    /\bboundary\s*=\s*"?----formdata-undici-/i.test(contentType)
  ) {
    try {
      // Live HTTP streams can have the same boundary, but Readable.toWeb
      // produces a default stream, unlike the encoder's byte stream.
      body.getReader({ mode: "byob" }).releaseLock();
    } catch {
      return Readable.fromWeb(body);
    }
    return Readable.fromWeb(
      body.pipeThrough(new TransformStream(), { preventCancel: true }),
    );
  }
  return Readable.fromWeb(body);
}

/** Mount at the application's GraphQL route. */
export function createGraphQLFetchHandler({
  schema,
  authenticate,
  uploads,
}: GraphQLFetchOptions) {
  const limits = uploads && uploadLimits(uploads);
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const contentType = request.headers.get("content-type") ?? "";
    const type = contentType.split(";")[0].trim().toLowerCase();
    let session: ReturnType<typeof startMultipart> | undefined;
    const abort = () => {
      session?.input.destroy();
      session?.close().catch(() => {});
    };
    try {
      let body: GraphQLOperation;
      if (type === "application/json") {
        const operation = await jsonOperation(request);
        if (!operation) {
          return Response.json(
            { errors: [{ message: "Invalid GraphQL request" }] },
            { status: 400 },
          );
        }
        body = operation;
      } else if (type === "multipart/form-data" && limits) {
        session = startMultipart(
          () => multipartInput(request, contentType),
          contentType,
          request.headers.get("content-length") ?? undefined,
          request.headers.get("graphql-require-preflight") ?? undefined,
          limits,
          schema,
        );
        request.signal.addEventListener("abort", abort, { once: true });
        body = await session.operation;
        if (session.error) {
          throw session.error;
        }
      } else {
        return new Response(null, { status: 415 });
      }
      const context = await buildFetchContext(request, authenticate);
      if (session?.error) {
        throw session.error;
      }
      const result = await graphql({
        schema,
        source: body.query,
        operationName: body.operationName ?? undefined,
        variableValues: body.variables,
        contextValue: context,
      });
      if (session?.error) {
        throw session.error;
      }
      // A validation error or denied operation may never consume a file.
      if (!result.errors) {
        await session?.completed;
      }
      return Response.json(result, { headers: context.responseHeaders });
    } catch (error) {
      if (error instanceof UploadError) {
        return Response.json(
          { errors: [{ message: error.message }] },
          { status: error.status },
        );
      }
      throw error;
    } finally {
      if (session) {
        request.signal.removeEventListener("abort", abort);
        session.input.destroy();
        await session.close();
      }
    }
  };
}
