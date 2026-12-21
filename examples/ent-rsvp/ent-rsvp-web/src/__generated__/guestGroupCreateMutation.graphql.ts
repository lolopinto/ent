/**
 * @generated SignedSource<<291c9ce0660c3ac6fd76252485554bae>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type GuestTag = "COWORKER" | "FAMILY" | "FRIEND" | "%future added value";
export type GuestGroupCreateInput = {
  eventId: string;
  guests?: ReadonlyArray<GuestGuestGroupCreateInput> | null | undefined;
  invitationName: string;
  tag?: GuestTag | null | undefined;
};
export type GuestGuestGroupCreateInput = {
  addressId?: string | null | undefined;
  emailAddress?: string | null | undefined;
  guestDataId?: string | null | undefined;
  name: string;
  tag?: GuestTag | null | undefined;
  title?: string | null | undefined;
};
export type guestGroupCreateMutation$variables = {
  input: GuestGroupCreateInput;
};
export type guestGroupCreateMutation$data = {
  readonly guestGroupCreate: {
    readonly guestGroup: {
      readonly id: string;
      readonly invitationName: string;
    };
  };
};
export type guestGroupCreateMutation = {
  response: guestGroupCreateMutation$data;
  variables: guestGroupCreateMutation$variables;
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
    "concreteType": "GuestGroupCreatePayload",
    "kind": "LinkedField",
    "name": "guestGroupCreate",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "concreteType": "GuestGroup",
        "kind": "LinkedField",
        "name": "guestGroup",
        "plural": false,
        "selections": [
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "id",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "invitationName",
            "storageKey": null
          }
        ],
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
    "name": "guestGroupCreateMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "guestGroupCreateMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "860527ea4cfcce075e93ab0163f0b63a",
    "id": null,
    "metadata": {},
    "name": "guestGroupCreateMutation",
    "operationKind": "mutation",
    "text": "mutation guestGroupCreateMutation(\n  $input: GuestGroupCreateInput!\n) {\n  guestGroupCreate(input: $input) {\n    guestGroup {\n      id\n      invitationName\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "15230261aee8aa1440199180d49456fc";

export default node;
