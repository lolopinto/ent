import {
  GraphQLBoolean,
  GraphQLNonNull,
  GraphQLString,
  GraphQLObjectType,
} from "graphql";
import type { Context } from "../../core/base";
import { PaginationInfo } from "../../core/query/query";

// NB: if this changes, need to update renderer.go also
export const GraphQLPageInfo = new GraphQLObjectType<PaginationInfo, Context>({
  name: "PageInfo",
  fields: () => ({
    hasNextPage: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve: (source: PaginationInfo) => {
        return source.hasNextPage || false;
      },
    },
    hasPreviousPage: {
      type: new GraphQLNonNull(GraphQLBoolean),
      resolve: (source: PaginationInfo) => {
        return source.hasPreviousPage || false;
      },
    },
    startCursor: {
      type: new GraphQLNonNull(GraphQLString),
    },
    endCursor: {
      type: new GraphQLNonNull(GraphQLString),
    },
  }),
});
