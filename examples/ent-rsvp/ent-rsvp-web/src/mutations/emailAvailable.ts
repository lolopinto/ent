import { graphql } from "react-relay";
import {
  emailAvailableMutation$variables,
  emailAvailableMutation$data,
} from "../__generated__/emailAvailableMutation.graphql";
import commit from "./base";

const mutation = graphql`
  mutation emailAvailableMutation($email: String!) {
    emailAvailable(email: $email)
  }
`;

export default commit<
  emailAvailableMutation$variables,
  emailAvailableMutation$data
>(mutation, true);
