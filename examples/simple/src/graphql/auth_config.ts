import { randomBytes } from "node:crypto";

export function loadAuthConfig(env: NodeJS.ProcessEnv) {
  const production = env.NODE_ENV === "production";
  function secret(name: string) {
    const value = env[name];
    if (value && Buffer.byteLength(value.trim()) >= 32) {
      return value;
    }
    if (production || value !== undefined) {
      throw new Error(`${name} must contain at least 32 bytes`);
    }
    // Local development and tests can use process-local signing keys.
    return randomBytes(32).toString("hex");
  }

  const sessionSecret = secret("SESSION_SECRET");
  const jwtSecret = secret("JWT_SECRET");
  if (sessionSecret === jwtSecret) {
    throw new Error("SESSION_SECRET and JWT_SECRET must be different");
  }
  return {
    sessionSecret,
    jwtSecret,
    trustedProxies:
      env.TRUSTED_PROXIES?.split(",")
        .map((address) => address.trim())
        .filter(Boolean) ?? [],
    cookie: { secure: production, httpOnly: true, sameSite: "lax" as const },
  };
}

// Codegen imports the mutation module without starting an HTTP server.
let config: ReturnType<typeof loadAuthConfig> | undefined;
export function getAuthConfig() {
  return (config ??= loadAuthConfig(process.env));
}
