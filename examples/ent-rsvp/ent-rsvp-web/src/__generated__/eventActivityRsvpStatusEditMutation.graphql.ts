/**
 * @generated SignedSource<<9331242311733c4ed57599cbce85338b>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type EventActivityRsvpStatusInput = "ATTENDING" | "DECLINED" | "UNKNOWN" | "%future added value";
export type EventActivityRsvpStatusEditInput = {
  dietaryRestrictions?: string | null | undefined;
  guestId: string;
  id: string;
  rsvpStatus: EventActivityRsvpStatusInput;
};
export type eventActivityRsvpStatusEditMutation$variables = {
  input: EventActivityRsvpStatusEditInput;
};
export type eventActivityRsvpStatusEditMutation$data = {
  readonly eventActivityRsvpStatusEdit: {
    readonly eventActivity: {
      readonly id: string;
    };
  };
};
export type eventActivityRsvpStatusEditMutation = {
  response: eventActivityRsvpStatusEditMutation$data;
  variables: eventActivityRsvpStatusEditMutation$variables;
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
    "concreteType": "EventActivityRsvpStatusEditPayload",
    "kind": "LinkedField",
    "name": "eventActivityRsvpStatusEdit",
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
    "name": "eventActivityRsvpStatusEditMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "eventActivityRsvpStatusEditMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "689629479d9e8d6b46e89fb9e7e247d8",
    "id": null,
    "metadata": {},
    "name": "eventActivityRsvpStatusEditMutation",
    "operationKind": "mutation",
    "text": "mutation eventActivityRsvpStatusEditMutation(\n  $input: EventActivityRsvpStatusEditInput!\n) {\n  eventActivityRsvpStatusEdit(input: $input) {\n    eventActivity {\n      id\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "2dd7c81191518c3f5cec5572d5c2b689";

export default node;
