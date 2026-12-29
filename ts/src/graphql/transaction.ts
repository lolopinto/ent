import type { GraphQLFieldResolver, GraphQLSchema } from "graphql";
import {
  withTransactionScope,
  type TransactionOptions,
} from "../core/transaction";

const wrapped = new WeakSet<GraphQLFieldResolver<unknown, unknown>>();

/**
 * Opt selected mutation resolvers into a transaction at schema composition.
 * The boundary includes generated ID loads. A standalone resolver commits
 * before payload resolution. With join enabled, the owner can inspect the
 * whole execution result and throw on GraphQL errors before committing.
 */
export function useTransactionScopes(
  schema: GraphQLSchema,
  mutations: Readonly<Record<string, TransactionOptions>>,
): void {
  const fields = schema.getMutationType()?.getFields();
  const changes = Object.entries(mutations).map(([name, options]) => {
    const field =
      fields &&
      Object.prototype.hasOwnProperty.call(fields, name) &&
      fields[name];
    if (!field || !field.resolve) {
      throw new Error(`missing mutation resolver for ${name}`);
    }
    const resolve = field.resolve;
    if (wrapped.has(resolve)) {
      throw new Error(`transaction scope already installed for ${name}`);
    }
    const scoped: typeof resolve = (source, args, context, info) =>
      withTransactionScope(
        async () => resolve(source, args, context, info),
        options,
      );
    return () => {
      wrapped.add(scoped);
      field.resolve = scoped;
    };
  });
  for (const apply of changes) {
    apply();
  }
}
