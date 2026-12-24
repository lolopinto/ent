/**
 * @generated SignedSource<<ba6d6c9f47d327df55201516dd106d07>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type GuestGroupDeleteInput = {
  id: string;
};
export type guestGroupDeleteMutation$variables = {
  input: GuestGroupDeleteInput;
};
export type guestGroupDeleteMutation$data = {
  readonly guestGroupDelete: {
    readonly deletedGuestGroupId: string | null | undefined;
  };
};
export type guestGroupDeleteMutation = {
  response: guestGroupDeleteMutation$data;
  variables: guestGroupDeleteMutation$variables;
};

const node: ConcreteRequest = (function(){
var v0 = [
  {
    "defaultValue": null,
    "kind": "LocalArgument",
    "name": "input"
  }
],
v1 = [
  {
    "alias": null,
    "args": [
      {
        "kind": "Variable",
        "name": "input",
        "variableName": "input"
      }
    ],
    "concreteType": "GuestGroupDeletePayload",
    "kind": "LinkedField",
    "name": "guestGroupDelete",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "kind": "ScalarField",
        "name": "deletedGuestGroupId",
        "storageKey": null
      }
    ],
    "storageKey": null
  }
];
return {
  "fragment": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Fragment",
    "metadata": null,
    "name": "guestGroupDeleteMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "guestGroupDeleteMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "959ee49646951115a12a0bae0cdc2154",
    "id": null,
    "metadata": {},
    "name": "guestGroupDeleteMutation",
    "operationKind": "mutation",
    "text": "mutation guestGroupDeleteMutation(\n  $input: GuestGroupDeleteInput!\n) {\n  guestGroupDelete(input: $input) {\n    deletedGuestGroupId\n  }\n}\n"
  }
};
})();

(node as any).hash = "652b68f8b73787c77fb80ef206dfb6c3";

export default node;
