import { graphql } from "react-relay";
import commit from "./base";

import {
  AuthGuestInput,
  authGuestMutation$data,
} from "../__generated__/authGuestMutation.graphql";

const mutation = graphql`
  mutation authGuestMutation($input: AuthGuestInput!) {
    authGuest(input: $input) {
      viewer {
        guest {
          id
          emailAddress
        }
        user {
          id
        }
      }
      token
    }
  }
`;

export default commit<AuthGuestInput, authGuestMutation$data>(mutation);
