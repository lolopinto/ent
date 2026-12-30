import {
  type Context,
  IDViewer,
  isRequestContext,
  type RequestContext,
} from "@snowtop/ent";
import { gqlContextType, gqlMutation, gqlQuery } from "@snowtop/ent/graphql";
import { getJWT } from "#src/context/jwt";
import { AuthCode, Guest, User } from "#src/ent/index";
import { GraphQLViewer } from "../../resolvers/viewer_type";
import { GraphQLError, GraphQLString } from "graphql";
import {
  AuthGuestInput,
  AuthGuestPayload,
  AuthUserInput,
  AuthUserPayload,
} from "./auth_types";

async function login(context: RequestContext, account: Guest | User) {
  const viewer = new IDViewer(account.id, { context, ent: account });
  await context.authViewer(viewer);
  const kind = account instanceof Guest ? "guest" : "user";
  return getJWT(context).sign(kind, String(account.id));
}

export class AuthResolver {
  @gqlMutation({
    class: "AuthResolver",
    name: "authGuest",
    type: AuthGuestPayload,
    args: [
      gqlContextType(),
      {
        name: "input",
        type: AuthGuestInput,
      },
    ],
    async: true,
  })
  async authGuest(
    context: Context,
    input: AuthGuestInput,
  ): Promise<AuthGuestPayload> {
    if (!isRequestContext(context)) {
      throw new Error("Login requires a Node HTTP request");
    }
    const id = await AuthCode.verifyInvite(input.emailAddress, input.code);
    const guest = id && (await Guest.load(new IDViewer(id, { context }), id));
    if (!guest || guest.emailAddress !== input.emailAddress) {
      throw new GraphQLError("invalid login credentials", {
        extensions: { code: "INVALID_INVITATION" },
      });
    }
    const token = await login(context, guest);
    return new AuthGuestPayload(token, new GraphQLViewer(context.getViewer()));
  }

  @gqlQuery({
    class: "AuthResolver",
    name: "emailAvailable",
    type: Boolean,
    args: [
      {
        name: "email",
        type: GraphQLString,
      },
    ],
    async: true,
  })
  async emailAvailable(email: string) {
    const f = User.getField("EmailAddress");
    if (!f || !f.format) {
      throw new Error("could not find field EmailAddress for User");
    }
    const val = f.format(email);
    const id = await User.loadIdFromEmailAddress(val);
    return id === undefined;
  }

  @gqlMutation({
    class: "AuthResolver",
    name: "emailAvailable",
    type: Boolean,
    args: [
      {
        name: "email",
        type: GraphQLString,
      },
    ],
    async: true,
  })
  async emailAvailableMutation(email: string) {
    return this.emailAvailable(email);
  }

  @gqlMutation({
    class: "AuthResolver",
    name: "authUser",
    type: AuthUserPayload,
    args: [
      gqlContextType(),
      {
        name: "input",
        type: AuthUserInput,
      },
    ],
    async: true,
  })
  async authUser(
    context: Context,
    input: AuthUserInput,
  ): Promise<AuthUserPayload> {
    if (!isRequestContext(context)) {
      throw new Error("Login requires a Node HTTP request");
    }
    const data = await User.validateEmailPassword(
      input.emailAddress,
      input.password,
    );
    const user =
      data && (await User.load(new IDViewer(data.id, { context }), data.id));
    if (!user) {
      throw new Error("invalid login credentials");
    }
    const token = await login(context, user);
    return new AuthUserPayload(token, new GraphQLViewer(context.getViewer()));
  }
}
