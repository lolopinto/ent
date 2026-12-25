import { randomBytes } from "node:crypto";
import type { Express } from "express";
import jwt from "jsonwebtoken";
import supertest from "supertest";
import { clearAuthHandlers } from "@snowtop/ent/auth";
import { createGraphQLFetchHandler, encodeGQLID } from "@snowtop/ent/graphql";
import schema from "../generated/schema";
import CreateUserAction from "../../ent/user/actions/create_user_action";
import EditUserAction from "../../ent/user/actions/edit_user_action";
import { randomEmail, random, randomPhoneNumber } from "../../util/random";
import { ExampleViewer, LoggedOutExampleViewer } from "../../viewer/viewer";
import { createApp } from "../app";

afterEach(clearAuthHandlers);

async function createUser(password: string) {
  return CreateUserAction.create(new LoggedOutExampleViewer(), {
    firstName: "first",
    lastName: "last",
    emailAddress: randomEmail(),
    password,
    phoneNumber: randomPhoneNumber(),
  }).saveX();
}

function login(app: Express, emailAddress: string, password: string) {
  return supertest(app)
    .post("/graphql")
    .send({
      query: `mutation Login($input: UserAuthJWTInput!) {
        userAuthJWT(input: $input) { viewerID token }
      }`,
      variables: { input: { emailAddress, password } },
    })
    .expect(200);
}

async function profile(app: Express, id: string, token?: string) {
  const request = supertest(app).post("/graphql");
  if (token) {
    request.set("Authorization", `Bearer ${token}`);
  }
  const result = await request
    .send({
      query: `query Profile($id: ID!) {
        viewer { viewerID }
        node(id: $id) { ... on User { firstName } }
      }`,
      variables: { id },
    })
    .expect(200);
  expect(result.body.errors).toBeUndefined();
  return result.body.data;
}

test("production requires a JWT signing key of at least 32 bytes", () => {
  const env = { NODE_ENV: "production" };
  expect(() => createApp(env)).toThrow("JWT_SECRET");
  expect(() => createApp({ ...env, JWT_SECRET: "short" })).toThrow(
    "JWT_SECRET",
  );
});

test("Fetch resolves the viewer and rejects Express-only login", async () => {
  const password = random();
  const user = await createUser(password);
  const handle = createGraphQLFetchHandler({
    schema,
    authenticate: () => new ExampleViewer(user.id),
  });
  async function execute(query: string, variables?: object) {
    const result = await handle(
      new Request("https://example.com/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      }),
    );
    return result.json();
  }

  expect(await execute("{ viewer { viewerID } }")).toEqual({
    data: { viewer: { viewerID: encodeGQLID(user) } },
  });
  const result = await execute(
    "mutation Login($input: UserAuthJWTInput!) { userAuthJWT(input: $input) { token } }",
    { input: { emailAddress: user.emailAddress, password } },
  );
  expect(result).toMatchObject({
    data: null,
    errors: [{ message: "Login requires a Node HTTP request" }],
  });
});

test("wrong credentials do not issue a token", async () => {
  const user = await createUser(random());
  const result = await login(createApp({}), user.emailAddress, random());
  expect(result.body.errors[0].message).toBe("invalid login credentials");
  expect(result.body.data).toBeNull();
});

test("a bearer token authenticates each request with fresh viewer data", async () => {
  const password = random();
  const user = await createUser(password);
  const secret = randomBytes(32).toString("hex");
  const app = createApp({ NODE_ENV: "production", JWT_SECRET: secret });
  const otherApp = createApp({});
  const result = await login(app, user.emailAddress, password);
  expect(result.body.errors).toBeUndefined();
  expect(result.headers["set-cookie"]).toBeUndefined();
  const { token, viewerID } = result.body.data.userAuthJWT;
  expect(viewerID).toBe(encodeGQLID(user));
  const claims = jwt.verify(token, secret) as jwt.JwtPayload;
  expect(claims.viewerID).toBe(user.id);
  expect(claims.exp! - claims.iat!).toBe(3600);

  expect(await profile(app, viewerID, token)).toEqual({
    viewer: { viewerID },
    node: { firstName: "first" },
  });
  await EditUserAction.create(new ExampleViewer(user.id), user, {
    firstName: "updated",
  }).saveX();
  expect(await profile(app, viewerID, token)).toEqual({
    viewer: { viewerID },
    node: { firstName: "updated" },
  });

  const anonymous = { viewer: { viewerID: null }, node: null };
  expect(await profile(app, viewerID)).toEqual(anonymous);
  expect(await profile(otherApp, viewerID, token)).toEqual(anonymous);
  expect(await profile(app, viewerID, "invalid")).toEqual(anonymous);
  const [header, payload, signature] = token.split(".");
  const truncated = Buffer.from(payload, "base64url")
    .subarray(0, -1)
    .toString("base64url");
  const malformed = [header, truncated, signature].join(".");
  expect(await profile(app, viewerID, malformed)).toEqual(anonymous);
  const expired = jwt.sign({ ...claims, exp: claims.iat! - 1 }, secret);
  expect(await profile(app, viewerID, expired)).toEqual(anonymous);
});
