import { randomBytes } from "node:crypto";
import type { RequestContext } from "@snowtop/ent";
import jwt from "jsonwebtoken";

export type ViewerKind = "user" | "guest";

const issuer = "ent-rsvp";
const audience = "ent-rsvp-api";

export function createJWT(env: NodeJS.ProcessEnv) {
  const secret =
    env.JWT_SECRET ??
    (env.NODE_ENV === "production"
      ? undefined
      : randomBytes(32).toString("hex"));
  if (!secret || Buffer.byteLength(secret.trim()) < 32) {
    throw new Error("JWT_SECRET must contain at least 32 bytes");
  }

  return {
    sign(kind: ViewerKind, id: string) {
      return jwt.sign({ kind }, secret, {
        algorithm: "HS256",
        subject: id,
        issuer,
        audience,
        expiresIn: "30d",
      });
    },
    verify(authorization?: string): { kind: ViewerKind; id: string } | null {
      const bearer = /^Bearer +(\S+)$/i.exec(authorization ?? "");
      if (!bearer) {
        return null;
      }
      try {
        const claims = jwt.verify(bearer[1], secret, {
          algorithms: ["HS256"],
          issuer,
          audience,
        });
        if (
          typeof claims !== "string" &&
          typeof claims.exp === "number" &&
          typeof claims.sub === "string" &&
          (claims.kind === "user" || claims.kind === "guest")
        ) {
          return { kind: claims.kind, id: claims.sub };
        }
      } catch (err) {
        if (
          !(err instanceof jwt.JsonWebTokenError) &&
          !(err instanceof SyntaxError)
        ) {
          throw err;
        }
      }
      return null;
    },
  };
}

export function getJWT(context: RequestContext): ReturnType<typeof createJWT> {
  const { request } = context;
  const app = "app" in request && request.app;
  if (
    typeof app !== "function" ||
    !("get" in app) ||
    typeof app.get !== "function"
  ) {
    throw new Error("JWT authentication requires Express");
  }
  return app.get("jwt");
}
