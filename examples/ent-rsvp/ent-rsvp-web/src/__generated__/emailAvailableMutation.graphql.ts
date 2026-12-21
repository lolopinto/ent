/**
 * @generated SignedSource<<2e322514bc0b5a99d2d9c932b2e9d015>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type emailAvailableMutation$variables = {
  email: string;
};
export type emailAvailableMutation$data = {
  readonly emailAvailable: boolean;
};
export type emailAvailableMutation = {
  response: emailAvailableMutation$data;
  variables: emailAvailableMutation$variables;
};

const node: ConcreteRequest = (function(){
var v0 = [
  {
    "defaultValue": null,
    "kind": "LocalArgument",
    "name": "email"
  }
],
v1 = [
  {
    "alias": null,
    "args": [
      {
        "kind": "Variable",
        "name": "email",
        "variableName": "email"
      }
    ],
    "kind": "ScalarField",
    "name": "emailAvailable",
    "storageKey": null
  }
];
return {
  "fragment": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Fragment",
    "metadata": null,
    "name": "emailAvailableMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "emailAvailableMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "bf6f78f0822bfddff05e367a9fa09532",
    "id": null,
    "metadata": {},
    "name": "emailAvailableMutation",
    "operationKind": "mutation",
    "text": "mutation emailAvailableMutation(\n  $email: String!\n) {\n  emailAvailable(email: $email)\n}\n"
  }
};
})();

(node as any).hash = "76933fa0890a5ee47192468295570511";

export default node;
