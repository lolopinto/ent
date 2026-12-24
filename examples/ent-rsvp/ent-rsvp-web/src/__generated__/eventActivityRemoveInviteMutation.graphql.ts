/**
 * @generated SignedSource<<5c3606a812cc6d14ee1ac71dbcdfbdef>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type EventActivityRemoveInviteInput = {
  id: string;
  inviteId: string;
};
export type eventActivityRemoveInviteMutation$variables = {
  input: EventActivityRemoveInviteInput;
};
export type eventActivityRemoveInviteMutation$data = {
  readonly eventActivityRemoveInvite: {
    readonly eventActivity: {
      readonly id: string;
    };
  };
};
export type eventActivityRemoveInviteMutation = {
  response: eventActivityRemoveInviteMutation$data;
  variables: eventActivityRemoveInviteMutation$variables;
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
    "concreteType": "EventActivityRemoveInvitePayload",
    "kind": "LinkedField",
    "name": "eventActivityRemoveInvite",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "concreteType": "EventActivity",
        "kind": "LinkedField",
        "name": "eventActivity",
        "plural": false,
        "selections": [
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "id",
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
    "name": "eventActivityRemoveInviteMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "eventActivityRemoveInviteMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "22a1cf81ab501d7c1586be855983b000",
    "id": null,
    "metadata": {},
    "name": "eventActivityRemoveInviteMutation",
    "operationKind": "mutation",
    "text": "mutation eventActivityRemoveInviteMutation(\n  $input: EventActivityRemoveInviteInput!\n) {\n  eventActivityRemoveInvite(input: $input) {\n    eventActivity {\n      id\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "c739ee6c74b4c6dc62ca861e038060d6";

export default node;
