/**
 * @generated SignedSource<<a002bf3f1c80658d5d68522c12a1aa7a>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type AddressEditInput = {
  apartment?: string | null | undefined;
  city?: string | null | undefined;
  id: string;
  ownerId?: string | null | undefined;
  ownerType?: string | null | undefined;
  state?: string | null | undefined;
  street?: string | null | undefined;
  zipCode?: string | null | undefined;
};
export type addressEditMutation$variables = {
  input: AddressEditInput;
};
export type addressEditMutation$data = {
  readonly addressEdit: {
    readonly address: {
      readonly id: string;
    };
  };
};
export type addressEditMutation = {
  response: addressEditMutation$data;
  variables: addressEditMutation$variables;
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
    "concreteType": "AddressEditPayload",
    "kind": "LinkedField",
    "name": "addressEdit",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "concreteType": "Address",
        "kind": "LinkedField",
        "name": "address",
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
    "name": "addressEditMutation",
    "selections": (v1/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "addressEditMutation",
    "selections": (v1/*:: as any*/)
  },
  "params": {
    "cacheID": "d2e2fd9b0cc2e12982e095a38144d695",
    "id": null,
    "metadata": {},
    "name": "addressEditMutation",
    "operationKind": "mutation",
    "text": "mutation addressEditMutation(\n  $input: AddressEditInput!\n) {\n  addressEdit(input: $input) {\n    address {\n      id\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "8c3290495487e90887e3d663f847c205";

export default node;
