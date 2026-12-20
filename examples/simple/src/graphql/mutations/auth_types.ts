import {
  gqlInputObjectType,
  gqlField,
  gqlObjectType,
} from "@snowtop/ent/graphql";
import { ID } from "@snowtop/ent";
import { GraphQLID, GraphQLString } from "graphql";

@gqlInputObjectType()
export class UserAuthJWTInput {
  @gqlField({
    class: "UserAuthJWTInput",
    type: GraphQLString,
  })
  emailAddress: string;
  @gqlField({
    class: "UserAuthJWTInput",
    type: GraphQLString,
  })
  password: string;

  constructor(emailAddress: string, password: string) {
    this.emailAddress = emailAddress;
    this.password = password;
  }
}

@gqlObjectType()
export class UserAuthJWTPayload {
  @gqlField({
    class: "UserAuthJWTPayload",
    type: GraphQLString,
  })
  token: string;

  @gqlField({
    class: "UserAuthJWTPayload",
    type: GraphQLID,
  })
  viewerID: ID;

  constructor(viewerID: ID, token: string) {
    this.token = token;
    this.viewerID = viewerID;
  }
}
