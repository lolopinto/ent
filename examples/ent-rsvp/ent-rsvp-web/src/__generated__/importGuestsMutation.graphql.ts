/**
 * @generated SignedSource<<a3388ea2ef8eaba1d07bc5ba59b3b331>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type importGuestsMutation$variables = {
  eventId: string;
  file: File;
};
export type importGuestsMutation$data = {
  readonly importGuests: {
    readonly id: string;
  };
};
export type importGuestsMutation = {
  response: importGuestsMutation$data;
  variables: importGuestsMutation$variables;
};

const node: ConcreteRequest = (function(){
var v0 = [
  {
    "defaultValue": null,
    "kind": "LocalArgument",
    "name": "eventId"
  },
  {
    "defaultValue": null,
    "kind": "LocalArgument",
    "name": "file"
  }
],
v1 = [
  {
    "alias": null,
    "args": [
      {
        "kind": "Variable",
        "name": "eventId",
        "variableName": "eventId"
      },
      {
        "kind": "Variable",
        "name": "file",
        "variableName": "file"
      }
    ],
    "concreteType": "Event",
    "kind": "LinkedField",
    "name": "importGuests",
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
];
return {
  "fragment": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Fragment",
    "metadata": null,
    "name": "importGuestsMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "importGuestsMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "e9412b3b88e5f000e2043d8e6b7de758",
    "id": null,
    "metadata": {},
    "name": "importGuestsMutation",
    "operationKind": "mutation",
    "text": "mutation importGuestsMutation(\n  $eventId: ID!\n  $file: Upload!\n) {\n  importGuests(eventId: $eventId, file: $file) {\n    id\n  }\n}\n"
  }
};
})();

(node as any).hash = "e90d015d003bea0754bc20eaf8ac1aec";

export default node;
