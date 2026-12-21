import { graphql } from "react-relay";
import {
  importGuestsMutation$data,
  importGuestsMutation$variables,
} from "../__generated__/importGuestsMutation.graphql";
import commit from "./base";
const mutation = graphql`
  mutation importGuestsMutation($eventId: ID!, $file: Upload!) {
    importGuests(eventId: $eventId, file: $file) {
      id
    }
  }
`;

export default commit<
  importGuestsMutation$variables,
  importGuestsMutation$data
>(mutation, true);
