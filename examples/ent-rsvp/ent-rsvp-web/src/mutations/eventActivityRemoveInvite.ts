import { graphql } from "react-relay";
import {
  EventActivityRemoveInviteInput,
  eventActivityRemoveInviteMutation$data,
} from "../__generated__/eventActivityRemoveInviteMutation.graphql";
import commit from "./base";

export default commit<
  EventActivityRemoveInviteInput,
  eventActivityRemoveInviteMutation$data
>(
  graphql`
    mutation eventActivityRemoveInviteMutation(
      $input: EventActivityRemoveInviteInput!
    ) {
      eventActivityRemoveInvite(input: $input) {
        eventActivity {
          id
        }
      }
    }
  `,
);
