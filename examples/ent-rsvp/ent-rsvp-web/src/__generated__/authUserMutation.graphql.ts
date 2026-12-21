/**
 * @generated SignedSource<<538b6334520da45a65936b254c986d42>>
 * @lightSyntaxTransform
 */

/* tslint:disable */
/* eslint-disable */
// @ts-nocheck

import type { ConcreteRequest } from 'relay-runtime';
export type AuthUserInput = {
  emailAddress: string;
  password: string;
};
export type authUserMutation$variables = {
  input: AuthUserInput;
};
export type authUserMutation$data = {
  readonly authUser: {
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
export type authUserMutation = {
  response: authUserMutation$data;
  variables: authUserMutation$variables;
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
    "concreteType": "AuthUserPayload",
    "kind": "LinkedField",
    "name": "authUser",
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
            "concreteType": "User",
            "kind": "LinkedField",
            "name": "user",
            "plural": false,
            "selections": [
              (v1/*:: as any*/)
            ],
            "storageKey": null
          },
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
    "name": "authUserMutation",
    "selections": (v2/*:: as any*/),
    "type": "Mutation",
    "abstractKey": null
  },
  "kind": "Request",
  "operation": {
    "argumentDefinitions": (v0/*:: as any*/),
    "kind": "Operation",
    "name": "authUserMutation",
    "selections": (v2/*:: as any*/)
  },
  "params": {
    "cacheID": "4d7429f350ca2c65dce5ceb9c33ea325",
    "id": null,
    "metadata": {},
    "name": "authUserMutation",
    "operationKind": "mutation",
    "text": "mutation authUserMutation(\n  $input: AuthUserInput!\n) {\n  authUser(input: $input) {\n    viewer {\n      user {\n        id\n      }\n      guest {\n        id\n        emailAddress\n      }\n    }\n    token\n  }\n}\n"
  }
};
})();

(node as any).hash = "5839203c8bbdcf0253db171f00132905";

export default node;
