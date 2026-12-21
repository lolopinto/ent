import { commitMutation } from "react-relay";
import { Environment, PayloadError, GraphQLTaggedNode } from "relay-runtime";

export default function commit<TInput, TResponse>(
  mutation: GraphQLTaggedNode,
  disableInputWrapping?: boolean,
) {
  return function (
    environment: Environment,
    input: TInput,
    callback?: (
      r: TResponse,
      errs: ReadonlyArray<PayloadError> | null | undefined,
    ) => void,
    onError: (error: Error) => void = console.error,
  ) {
    return commitMutation(environment, {
      mutation,
      variables: (disableInputWrapping ? input : { input }) as Record<
        string,
        unknown
      >,
      onCompleted: (response, errors) => {
        if (callback) {
          Promise.resolve(callback(response as TResponse, errors));
        }
      },
      onError,
    });
  };
}
