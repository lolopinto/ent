/**
 * @generated SignedSource<<8d226755e496ed99141b7166a8ecad77>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type AuthGuestInput = {
  code: string;
  emailAddress: string;
};
export type authGuestMutation$variables = {
  input: AuthGuestInput;
};
export type authGuestMutation$data = {
  readonly authGuest: {
    readonly token: string;
    readonly viewer: {
      readonly guest: {
        readonly emailAddress: string | null | undefined;
        readonly id: string;
      } | null | undefined;
      readonly user: {
        readonly id: string;
      } | null | undefined;
    };
  };
};
export type authGuestMutation = {
  response: authGuestMutation$data;
  variables: authGuestMutation$variables;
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
    "concreteType": "AuthGuestPayload",
    "kind": "LinkedField",
    "name": "authGuest",
    "plural": false,
    "selections": [
      {
        "alias": null,
        "args": null,
        "concreteType": "Viewer",
        "kind": "LinkedField",
        "name": "viewer",
        "plural": false,
        "selections": [
          {
            "alias": null,
            "args": null,
            "concreteType": "Guest",
            "kind": "LinkedField",
            "name": "guest",
            "plural": false,
            "selections": [
              (v1/*:: as any*/),
              {
                "alias": null,
                "args": null,
                "kind": "ScalarField",
                "name": "emailAddress",
                "storageKey": null
              }
            ],
            "storageKey": null
          },
          {
            "alias": null,
            "args": null,
            "concreteType": "User",
            "kind": "LinkedField",
            "name": "user",
            "plural": false,
            "selections": [
              (v1/*:: as any*/)
            ],
            "storageKey": null
          }
        ],
        "storageKey": null
      },
      {
        "alias": null,
        "args": null,
        "kind": "ScalarField",
        "name": "token",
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
    "name": "authGuestMutation",
    "selections": (v2/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "authGuestMutation",
    "selections": (v2/*:: as any*/)
  },
  "params": {
    "cacheID": "3197fed2c8e6c999f35091e8805f1259",
    "id": null,
    "metadata": {},
    "name": "authGuestMutation",
    "operationKind": "mutation",
    "text": "mutation authGuestMutation(\n  $input: AuthGuestInput!\n) {\n  authGuest(input: $input) {\n    viewer {\n      guest {\n        id\n        emailAddress\n      }\n      user {\n        id\n      }\n    }\n    token\n  }\n}\n"
  }
};
})();

(node as any).hash = "fabed21ee31eee105f8204480957003c";

export default node;
