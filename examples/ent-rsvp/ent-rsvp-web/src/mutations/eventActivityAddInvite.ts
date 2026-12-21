import { graphql } from "react-relay";
import {
  EventActivityAddInviteInput,
  eventActivityAddInviteMutation$data,
} from "../__generated__/eventActivityAddInviteMutation.graphql";
import commit from "./base";

export default commit<
  EventActivityAddInviteInput,
  eventActivityAddInviteMutation$data
>(
  graphql`
    mutation eventActivityAddInviteMutation(
      $input: EventActivityAddInviteInput!
    ) {
      eventActivityAddInvite(input: $input) {
        eventActivity {
          id
        }
      }
    }
  `,
);
