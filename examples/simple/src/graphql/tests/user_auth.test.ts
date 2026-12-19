import { randomBytes } from "node:crypto";
import { Express } from "express";
import { createApp } from "../app";
import { loadAuthConfig } from "../auth_config";
import supertest from "supertest";
import { encodeGQLID } from "@snowtop/ent/graphql";
import schema from "../generated/schema";
import { clearAuthHandlers } from "@snowtop/ent/auth";
import {
  queryRootConfig,
  expectQueryFromRoot,
  expectMutation,
} from "@snowtop/ent-graphql-tests";
import { PassportAuthHandler } from "@snowtop/ent-passport";
import CreateUserAction, {
  UserCreateInput,
} from "../../ent/user/actions/create_user_action";
import { randomEmail, random, randomPhoneNumber } from "../../util/random";
import { User } from "../../ent/";
import { LoggedOutExampleViewer } from "../../viewer/viewer";

afterEach(() => {
  clearAuthHandlers();
});

function getUserRootConfig(
  user: User,
  partialConfig?: Partial<queryRootConfig>,
): queryRootConfig {
  return {
    schema: schema,
    root: "node",
    args: {
      id: encodeGQLID(user),
    },
    inlineFragmentRoot: "User",
    ...partialConfig,
  };
}

const loggedOutViewer = new LoggedOutExampleViewer();
async function createUser(input?: Partial<UserCreateInput>): Promise<User> {
  return CreateUserAction.create(loggedOutViewer, {
    firstName: "first",
    lastName: "last",
    emailAddress: randomEmail(),
    password: random(),
    phoneNumber: randomPhoneNumber(),
    ...input,
  }).saveX();
}

test("no viewer", async () => {
  const user = await createUser();

  await expectQueryFromRoot(
    getUserRootConfig(user, {
      rootQueryNull: true,
    }),
    ["id", null],
  );
});

test("wrong login credentials", async () => {
  const user = await createUser();

  await expectMutation(
    {
      mutation: "userAuth",
      schema,
      args: {
        emailAddress: user.emailAddress,
        password: random(),
      },
      expectedError: /not the right credentials/,
    },
    ["viewerID", null],
  );
});

test("right credentials", async () => {
  const pw = random();
  const user = await createUser({
    password: pw,
  });

  const st = await expectMutation(
    {
      // pass a function that takes a server that keeps track of cookies etc
      // and use that for this request
      test: (app: Express) => {
        return supertest.agent(app);
      },
      init: PassportAuthHandler.testInitSessionBasedFunction("secret", {
        loadOptions: User.loaderOptions(),
      }),
      mutation: "userAuth",
      schema,
      args: {
        emailAddress: user.emailAddress,
        password: pw,
      },
    },
    ["viewerID", encodeGQLID(user)],
  );

  // send to authed server from above
  // and user is logged in and can make queries!
  await expectQueryFromRoot(
    getUserRootConfig(user, {
      // pass the agent used above to the same server and user is authed!
      test: st,
    }),
    ["id", encodeGQLID(user)],
    ["emailAddress", user.emailAddress],
  );

  // independent server, nothing is saved. user isn't logged in
  await expectQueryFromRoot(
    getUserRootConfig(user, {
      rootQueryNull: true,
    }),
    ["id", null],
  );
});

function loginRequest(app: Express, emailAddress: string, password: string) {
  return supertest(app)
    .post("/graphql")
    .send({
      query: `mutation Login($input: UserAuthInput!) {
        userAuth(input: $input) { viewerID }
      }`,
      variables: { input: { emailAddress, password } },
    });
}

test("local login still issues a cookie over HTTP", async () => {
  const password = random();
  const user = await createUser({ password });
  const app = createApp(loadAuthConfig({}));
  const login = await loginRequest(app, user.emailAddress, password).expect(
    200,
  );
  expect(login.body).toEqual({
    data: { userAuth: { viewerID: encodeGQLID(user) } },
  });
  const [cookie] = login.get("Set-Cookie")!;
  expect(cookie).toMatch(/; HttpOnly/i);
  expect(cookie).not.toMatch(/; Secure/i);
});

test("production session persists through a trusted HTTPS proxy", async () => {
  const password = random();
  const user = await createUser({ password });
  const app = createApp(
    loadAuthConfig({
      NODE_ENV: "production",
      SESSION_SECRET: randomBytes(32).toString("hex"),
      JWT_SECRET: randomBytes(32).toString("hex"),
      TRUSTED_PROXIES: "127.0.0.1, ::1",
    }),
  );
  const login = await loginRequest(app, user.emailAddress, password)
    .set("X-Forwarded-Proto", "https")
    .expect(200);
  expect(login.body).toEqual({
    data: { userAuth: { viewerID: encodeGQLID(user) } },
  });
  const [cookie] = login.get("Set-Cookie")!;
  expect(cookie).toMatch(/; Secure/i);
  expect(cookie).toMatch(/; HttpOnly/i);
  expect(cookie).toMatch(/; SameSite=Lax/i);

  // Supertest uses HTTP on the internal hop. Replay the browser's HTTPS cookie.
  const viewer = await supertest(app)
    .post("/graphql")
    .set("X-Forwarded-Proto", "https")
    .set("Cookie", cookie.split(";")[0])
    .send({
      query: `query Viewer($id: ID!) {
        node(id: $id) { ... on User { emailAddress } }
      }`,
      variables: { id: encodeGQLID(user) },
    })
    .expect(200);
  expect(viewer.body).toEqual({
    data: { node: { emailAddress: user.emailAddress } },
  });
});

test("production ignores forwarded HTTPS from an untrusted peer", async () => {
  const app = createApp(
    loadAuthConfig({
      NODE_ENV: "production",
      SESSION_SECRET: randomBytes(32).toString("hex"),
      JWT_SECRET: randomBytes(32).toString("hex"),
    }),
  );
  const response = await loginRequest(app, randomEmail(), random()).set(
    "X-Forwarded-Proto",
    "https",
  );
  expect(response.get("Set-Cookie")).toBeUndefined();
  expect(response.body.errors[0].message).toBe("Session login requires HTTPS");
});
