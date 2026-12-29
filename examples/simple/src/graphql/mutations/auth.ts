import {
  gqlMutation,
  gqlContextType,
  encodeGQLID,
  gqlInputObjectType,
  gqlField,
} from "@snowtop/ent/graphql";
import { type Context, isRequestContext } from "@snowtop/ent";
import { User } from "../../ent/user";
import { ExampleViewer } from "../../viewer/viewer";
import { getJWT } from "../jwt";
import { UserAuthJWTInput, UserAuthJWTPayload } from "./auth_types";
import { GraphQLString } from "graphql";

@gqlInputObjectType({
  name: "PhoneAvailableArg",
})
export class PhoneAvailableInput {
  @gqlField({
    class: "PhoneAvailableInput",
    type: GraphQLString,
  })
  phoneNumber: string;

  constructor(phone: string) {
    this.phoneNumber = phone;
  }
}

export class AuthResolver {
  @gqlMutation({
    class: "AuthResolver",
    name: "userAuthJWT",
    type: "UserAuthJWTPayload",
    description: "authenticate a user with JWT",
    async: true,
    args: [
      gqlContextType(),
      {
        name: "input",
        type: "UserAuthJWTInput",
      },
    ],
  })
  async userAuthJWT(
    context: Context<ExampleViewer>,
    input: UserAuthJWTInput,
  ): Promise<UserAuthJWTPayload> {
    if (!isRequestContext(context)) {
      throw new Error("Login requires a Node HTTP request");
    }
    const data = await User.validateEmailPassword(
      input.emailAddress,
      input.password,
    );
    if (!data) {
      throw new Error("invalid login credentials");
    }
    const viewer = new ExampleViewer(data.id);
    viewer.setContext(context);
    const user = await viewer.viewer();
    if (!user) {
      throw new Error("invalid login credentials");
    }
    await context.authViewer(viewer);
    return new UserAuthJWTPayload(
      encodeGQLID(user),
      getJWT(context).sign(String(user.id)),
    );
  }

  @gqlMutation({
    class: "AuthResolver",
    name: "phoneAvailable",
    type: Boolean,
    args: [
      {
        name: "input",
        type: "PhoneAvailableInput",
      },
    ],
    async: true,
  })
  async phoneAvailable(input: PhoneAvailableInput) {
    const f = User.getField("PhoneNumber");
    if (!f || !f.format) {
      throw new Error("could not find field PhoneNumber for User");
    }
    const val = f.format(input.phoneNumber);
    const id = await User.loadIdFromPhoneNumber(val);
    return id === undefined;
  }
}
