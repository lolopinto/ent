import { randomBytes } from "node:crypto";
import { loadAuthConfig } from "../auth_config";

test("production requires separate session and JWT signing keys", () => {
  const env = { NODE_ENV: "production" };
  const session = randomBytes(32).toString("hex");
  const jwt = randomBytes(32).toString("hex");
  expect(() => loadAuthConfig(env)).toThrow("SESSION_SECRET");
  const config = { ...env, SESSION_SECRET: session };
  expect(() => loadAuthConfig(config)).toThrow("JWT_SECRET");
  expect(() => loadAuthConfig({ ...config, JWT_SECRET: "short" })).toThrow(
    "JWT_SECRET",
  );
  expect(() => loadAuthConfig({ ...config, JWT_SECRET: session })).toThrow(
    "must be different",
  );
  expect(loadAuthConfig({ ...config, JWT_SECRET: jwt })).toEqual({
    sessionSecret: session,
    trustedProxies: [],
    jwtSecret: jwt,
    cookie: { secure: true, httpOnly: true, sameSite: "lax" },
  });
});

test("local sessions use ephemeral keys and support loopback HTTP", () => {
  const config = loadAuthConfig({});
  expect(config.sessionSecret).not.toBe(config.jwtSecret);
  expect(config.jwtSecret).not.toBe(loadAuthConfig({}).jwtSecret);
  expect(config.cookie.secure).toBe(false);
});
