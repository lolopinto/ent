import { GraphQLScalarType } from "graphql";

export const MatrixSlug = new GraphQLScalarType({
  name: "MatrixSlug",
  description: "A local scalar loaded without a src alias",
});
