import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import type { RequestContext } from "@snowtop/ent";
import type { AuthHandler } from "@snowtop/ent/auth";
import { ExampleViewer } from "../viewer/viewer";

const issuer = "https://foo.com";
const audience = "https://foo.com/website";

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
    sign(viewerID: string) {
      return jwt.sign({ viewerID }, secret, {
        algorithm: "HS256",
        subject: viewerID,
        issuer,
        audience,
        expiresIn: "1h",
      });
    },
    verify(token: string) {
      try {
        const claims = jwt.verify(token, secret, {
          algorithms: ["HS256"],
          issuer,
          audience,
        });
        if (
          typeof claims !== "string" &&
          typeof claims.exp === "number" &&
          typeof claims.sub === "string" &&
          claims.sub === claims.viewerID
        ) {
          return claims.sub;
        }
      } catch (err) {
        // jsonwebtoken can surface a JSON parse error for a malformed payload.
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

// Ent shares auth handlers across apps. Use the app serving this request.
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

export const jwtAuthHandler: AuthHandler = {
  async authViewer(context: RequestContext<ExampleViewer>) {
    const bearer = /^Bearer +([^\s]+)$/i.exec(
      context.request.headers.authorization ?? "",
    );
    if (!bearer) {
      return null;
    }
    const id = getJWT(context).verify(bearer[1]);
    if (!id) {
      return null;
    }
    const viewer = new ExampleViewer(id);
    viewer.setContext(context);
    return (await viewer.viewer()) ? viewer : null;
  },
};
