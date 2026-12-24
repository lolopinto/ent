/**
 * @generated SignedSource<<27d2bf75888db326705f288c0f2c66b2>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type EventActivityCreateInput = {
  address?: AddressEventActivityCreateInput | null | undefined;
  addressId?: string | null | undefined;
  description?: string | null | undefined;
  endTime?: any | null | undefined;
  eventId: string;
  inviteAllGuests?: boolean | null | undefined;
  location: string;
  name: string;
  startTime: any;
};
export type AddressEventActivityCreateInput = {
  apartment?: string | null | undefined;
  city: string;
  state: string;
  street: string;
  zipCode: string;
};
export type eventActivityCreateMutation$variables = {
  input: EventActivityCreateInput;
};
export type eventActivityCreateMutation$data = {
  readonly eventActivityCreate: {
    readonly eventActivity: {
      readonly address: {
        readonly apartment: string | null | undefined;
        readonly city: string;
        readonly id: string;
        readonly state: string;
        readonly street: string;
        readonly zipCode: string;
      } | null | undefined;
      readonly endTime: any | null | undefined;
      readonly id: string;
      readonly inviteAllGuests: boolean;
      readonly location: string;
      readonly name: string;
      readonly startTime: any;
    };
  };
};
export type eventActivityCreateMutation = {
  response: eventActivityCreateMutation$data;
  variables: eventActivityCreateMutation$variables;
};

const node: ConcreteRequest = (function(){
var v0 = [
  {
    "defaultValue": null,
    "kind": "LocalArgument",
    "name": "input"
  }
],
v1 = {
  "alias": null,
  "args": null,
  "kind": "ScalarField",
  "name": "id",
  "storageKey": null
},
v2 = [
  {
    "alias": null,
    "args": [
      {
        "kind": "Variable",
        "name": "input",
        "variableName": "input"
      }
    ],
    "concreteType": "EventActivityCreatePayload",
    "kind": "LinkedField",
    "name": "eventActivityCreate",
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
          (v1/*:: as any*/),
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "name",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "startTime",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "endTime",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "location",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "kind": "ScalarField",
            "name": "inviteAllGuests",
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "concreteType": "Address",
            "kind": "LinkedField",
            "name": "address",
            "plural": false,
            "selections": [
              (v1/*:: as any*/),
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "street",
                "storageKey": null
              },
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "city",
                "storageKey": null
              },
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "state",
                "storageKey": null
              },
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "zipCode",
                "storageKey": null
              },
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "apartment",
                "storageKey": null
              }
            ],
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
    "name": "eventActivityCreateMutation",
    "selections": (v2/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "eventActivityCreateMutation",
    "selections": (v2/*:: as any*/)
  },
  "params": {
    "cacheID": "7202c2e69fc109a244e8aa10b3bb9b0c",
    "id": null,
    "metadata": {},
    "name": "eventActivityCreateMutation",
    "operationKind": "mutation",
    "text": "mutation eventActivityCreateMutation(\n  $input: EventActivityCreateInput!\n) {\n  eventActivityCreate(input: $input) {\n    eventActivity {\n      id\n      name\n      startTime\n      endTime\n      location\n      inviteAllGuests\n      address {\n        id\n        street\n        city\n        state\n        zipCode\n        apartment\n      }\n    }\n  }\n}\n"
  }
};
})();

(node as any).hash = "b5e597c6f2ed3464426ddcbaefd8e233";

export default node;
