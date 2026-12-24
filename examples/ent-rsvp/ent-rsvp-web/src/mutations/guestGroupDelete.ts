import { graphql, commitMutation } from "react-relay";
import {
  Environment,
  PayloadError,
  RecordSourceSelectorProxy,
  ConnectionHandler,
} from "relay-runtime";
import {
  GuestGroupDeleteInput,
  guestGroupDeleteMutation$data,
} from "../__generated__/guestGroupDeleteMutation.graphql";

const mutation = graphql`
  mutation guestGroupDeleteMutation($input: GuestGroupDeleteInput!) {
    guestGroupDelete(input: $input) {
      deletedGuestGroupId
    }
  }
`;

export default function commit(
  environment: Environment,
  eventId: string,
  input: GuestGroupDeleteInput,
  callback?: (
    r: guestGroupDeleteMutation$data,
    errs: ReadonlyArray<PayloadError> | null | undefined,
  ) => void,
) {
  return commitMutation(environment, {
    mutation,
    updater: (store: RecordSourceSelectorProxy) => {
      // per https://relay.dev/docs/guided-tour/list-data/updating-connections/
      // and https://github.com/relayjs/relay-examples/blob/master/todo/js/mutations/RemoveTodoMutation.js#L64

      const payload = store.getRootField("guestGroupDelete");
      const deletedID = payload.getValue("deletedGuestGroupId");
      if (typeof deletedID !== "string") {
        throw new Error(
          `Expected guestGroupDelete.deletedGuestGroupId to be string, but got: ${typeof deletedID}`,
        );
      }

      const objProxy = store.get(eventId);
      const conn = ConnectionHandler.getConnection(
        objProxy,
        "Event_guestGroups",
      );
      if (!conn) {
        throw new Error(`couldn't load connection`);
      }
      ConnectionHandler.deleteNode(conn, deletedID);
    },

    variables: { input },
    onCompleted: (response: guestGroupDeleteMutation$data, errors) => {
      if (callback) {
        Promise.resolve(callback(response, errors));
      }
    },
    onError: (err) => console.error(err),
  });
}
