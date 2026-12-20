import { createApp } from "../app";
import { getAuthConfig, loadAuthConfig } from "../auth_config";
import supertest from "supertest";
import jwt, { JwtPayload } from "jsonwebtoken";
import { Express } from "express";
import {
  queryRootConfig,
  expectQueryFromRoot,
  expectMutation,
} from "@snowtop/ent-graphql-tests";
import { Data } from "@snowtop/ent";
import { clearAuthHandlers } from "@snowtop/ent/auth";
import { encodeGQLID } from "@snowtop/ent/graphql";
import { PassportStrategyHandler } from "@snowtop/ent-passport";
import schema from "../generated/schema";
import CreateUserAction, {
  UserCreateInput,
} from "../../ent/user/actions/create_user_action";
import { randomEmail, random, randomPhoneNumber } from "../../util/random";
import { User } from "../../ent";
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
      mutation: "userAuthJWT",
      schema,
      args: {
        emailAddress: user.emailAddress,
        password: random(),
      },
      expectedError: /invalid login credentials/,
    },
    ["token", null],
    ["viewerID", null],
  );
});

test("right credentials", async () => {
  const pw = random();
  const user = await createUser({
    password: pw,
  });

  let bearerToken: string | undefined;

  const st = await expectMutation(
    {
      // pass a function that takes a server that keeps track of cookies etc
      // and use that for this request
      test: (app: Express) => {
        return supertest.agent(app);
      },
      init: PassportStrategyHandler.testInitJWTFunction({
        secretOrKey: getAuthConfig().jwtSecret,
        loaderOptions: User.loaderOptions(),
        authOptions: {
          session: false,
        },
      }),
      mutation: "userAuthJWT",
      schema,
      args: {
        emailAddress: user.emailAddress,
        password: pw,
      },
    },
    [
      "token",
      (token: string) => {
        const decoded = jwt.decode(token) as JwtPayload;
        expect(decoded).not.toBe(null);
        expect(decoded!["viewerID"]).toBe(user.id);

        bearerToken = token;
      },
    ],
    ["viewerID", encodeGQLID(user)],
  );

  let headers: Data = {};
  if (bearerToken) {
    headers["Authorization"] = `Bearer ${bearerToken}`;
  }
  // send to authed server from above
  // and user is logged in and can make queries!
  await expectQueryFromRoot(
    getUserRootConfig(user, {
      // pass the agent used above to the same server and user is authed!
      test: st,
      // also pass the token as a bearer token for authorization
      headers: headers,
    }),
    ["id", encodeGQLID(user)],
    ["emailAddress", user.emailAddress],
  );

  // same server, no token, user isn't logged in
  await expectQueryFromRoot(
    getUserRootConfig(user, {
      // pass the agent used above to the same server and user is authed!
      test: st,
      rootQueryNull: true,
    }),
    ["id", null],
    ["emailAddress", null],
  );

  // independent server, nothing is saved + no token. user isn't logged in
  await expectQueryFromRoot(
    getUserRootConfig(user, {
      rootQueryNull: true,
    }),
    ["id", null],
  );
});

test.each(["userAuthJWT", "userAuthJWT2"])(
  "%s issues a bearer token scoped to the configured app",
  async (mutation) => {
    const password = random();
    const user = await createUser({ password });
    const auth = loadAuthConfig({});
    const app = createApp(auth);
    const otherApp = createApp();
    const args =
      mutation === "userAuthJWT"
        ? "input: {emailAddress: $email, password: $password}"
        : "emailAddress: $email, password: $password";
    const login = await supertest(app)
      .post("/graphql")
      .send({
        query: `mutation Login($email: String!, $password: String!) {
          login: ${mutation}(${args}) { viewerID token }
        }`,
        variables: { email: user.emailAddress, password },
      })
      .expect(200);
    expect(login.body.errors).toBeUndefined();
    const { token, viewerID } = login.body.data.login;
    expect(viewerID).toBe(encodeGQLID(user));
    expect(jwt.verify(token, auth.jwtSecret)).toMatchObject({
      viewerID: user.id,
    });

    async function viewer(server: Express) {
      const result = await supertest(server)
        .post("/graphql")
        .set("Authorization", `Bearer ${token}`)
        .send({ query: "{ viewer { viewerID } }" })
        .expect(200);
      expect(result.body.errors).toBeUndefined();
      return result.body.data.viewer.viewerID;
    }
    expect(await viewer(app)).toBe(viewerID);
    expect(await viewer(otherApp)).toBeNull();
  },
);
