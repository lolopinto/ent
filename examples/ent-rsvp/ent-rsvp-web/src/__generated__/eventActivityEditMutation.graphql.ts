/**
 * @generated SignedSource<<8d03cf9a12118ef4efbfb5755c8248bf>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type EventActivityEditInput = {
  addressId?: string | null | undefined;
  description?: string | null | undefined;
  endTime?: any | null | undefined;
  eventId?: string | null | undefined;
  id: string;
  inviteAllGuests?: boolean | null | undefined;
  location?: string | null | undefined;
  name?: string | null | undefined;
  startTime?: any | null | undefined;
};
export type eventActivityEditMutation$variables = {
  input: EventActivityEditInput;
};
export type eventActivityEditMutation$data = {
  readonly eventActivityEdit: {
    readonly eventActivity: {
      readonly id: string;
    };
  };
};
export type eventActivityEditMutation = {
  response: eventActivityEditMutation$data;
  variables: eventActivityEditMutation$variables;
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
    "concreteType": "EventActivityEditPayload",
    "kind": "LinkedField",
    "name": "eventActivityEdit",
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
    "name": "eventActivityEditMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "eventActivityEditMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "d15e7f85e7c342c755023d8ae74ff9db",
    "id": null,
    "metadata": {},
    "name": "eventActivityEditMutation",
    "operationKind": "mutation",
    "text": "mutation eventActivityEditMutation(\n  $input: EventActivityEditInput!\n) {\n  eventActivityEdit(input: $input) {\n    eventActivity {\n      id\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "b02a1e140a305e1d74247946307adfcd";

export default node;
