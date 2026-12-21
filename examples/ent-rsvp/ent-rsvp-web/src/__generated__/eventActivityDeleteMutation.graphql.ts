/**
 * @generated SignedSource<<2d9aa67016c7e0be97c205650bb4b106>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type EventActivityDeleteInput = {
  id: string;
};
export type eventActivityDeleteMutation$variables = {
  input: EventActivityDeleteInput;
};
export type eventActivityDeleteMutation$data = {
  readonly eventActivityDelete: {
    readonly deletedEventActivityId: string | null | undefined;
  };
};
export type eventActivityDeleteMutation = {
  response: eventActivityDeleteMutation$data;
  variables: eventActivityDeleteMutation$variables;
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
    "concreteType": "EventActivityDeletePayload",
    "kind": "LinkedField",
    "name": "eventActivityDelete",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "kind": "ScalarField",
        "name": "deletedEventActivityId",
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
    "name": "eventActivityDeleteMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "eventActivityDeleteMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "057209ffe09fb1cefd97fe68cf90033d",
    "id": null,
    "metadata": {},
    "name": "eventActivityDeleteMutation",
    "operationKind": "mutation",
    "text": "mutation eventActivityDeleteMutation(\n  $input: EventActivityDeleteInput!\n) {\n  eventActivityDelete(input: $input) {\n    deletedEventActivityId\n  }\n}\n"
  }
};
})();

(node as any).hash = "2fe153979aa2b7091b651c5d4343b8d0";

export default node;
