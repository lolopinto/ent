import { graphql, type GraphQLSchema } from "graphql";
import { buildFetchContext, type FetchAuthenticator } from "../auth";

export interface GraphQLFetchOptions {
  schema: GraphQLSchema;
  authenticate?: FetchAuthenticator;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** JSON POST endpoint for Fetch servers. Mount it at the application's GraphQL route. */
export function createGraphQLFetchHandler({
  schema,
  authenticate,
}: GraphQLFetchOptions) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const type = request.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    if (type !== "application/json") {
      return new Response(null, { status: 415 });
    }
    const body: unknown = await request.json().catch(() => null);
    if (
      !isObject(body) ||
      typeof body.query !== "string" ||
      !body.query.trim() ||
      (body.operationName != null && typeof body.operationName !== "string") ||
      (body.variables != null && !isObject(body.variables))
    ) {
      return Response.json(
        { errors: [{ message: "Invalid GraphQL request" }] },
        { status: 400 },
      );
    }
    const context = await buildFetchContext(request, authenticate);
    const result = await graphql({
      schema,
      source: body.query,
      operationName: body.operationName ?? undefined,
      variableValues: body.variables ?? undefined,
      contextValue: context,
    });
    return Response.json(result, { headers: context.responseHeaders });
  };
}
