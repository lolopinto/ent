import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLString,
  GraphQLNonNull,
  GraphQLID,
  GraphQLList,
  GraphQLBoolean,
  GraphQLInt,
  GraphQLEnumType,
} from "graphql";
import { GraphQLUpload, graphqlUploadExpress } from "@snowtop/ent/graphql/upload";
import * as fs from "fs";
import { text } from "node:stream/consumers";
import supertest from "supertest";

import {
  queryRootConfig,
  mutationRootConfig,
  expectQueryFromRoot,
  expectMutation,
  cleanupBunGraphQLTestAgent,
} from "./index";

import { GraphQLNodeInterface } from "@snowtop/ent/graphql";
import { buildContext } from "@snowtop/ent/auth";
import {
  getGraphQLParameters,
  processRequest,
  sendResult,
} from "graphql-helix";

async function withBunRuntime(fn: () => Promise<void>) {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "bun");
  const afterAllFn = (globalThis as any).afterAll;
  Object.defineProperty(process.versions, "bun", {
    value: "test",
    configurable: true,
  });
  (globalThis as any).afterAll = undefined;
  try {
    await fn();
  } finally {
    (globalThis as any).afterAll = afterAllFn;
    if (descriptor) {
      Object.defineProperty(process.versions, "bun", descriptor);
    } else {
      delete (process.versions as any).bun;
    }
  }
}

test("field paths and nested objects preserve names shared with Object", async () => {
  const item = new GraphQLObjectType({
    name: "Item",
    fields: { toString: { type: GraphQLString } },
  });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        item: { type: item, resolve: () => ({ toString: "value" }) },
      },
    }),
  });
  const config = { schema, args: {}, root: "item" };
  await expectQueryFromRoot(config, ["toString", "value"]);
  await expectQueryFromRoot(config, ["", { toString: "value" }]);
});

test("simplest query", async () => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "RootQueryType",
      fields: {
        hello: {
          type: GraphQLString,
          resolve() {
            return "world";
          },
        },
      },
    }),
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {},
    root: "hello",
    // debugMode: true,
  };

  // root query
  await expectQueryFromRoot(cfg, ["", "world"]);
});

test("bun mode preserves the Express app test factory contract", async () => {
  await withBunRuntime(async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "RootQueryType",
        fields: {
          hello: {
            type: GraphQLString,
            resolve() {
              return "world";
            },
          },
        },
      }),
    });

    let factoryCalled = false;
    let factoryAgent: supertest.Agent | undefined;
    const cfg: queryRootConfig = {
      schema,
      args: {},
      root: "hello",
      test: (app) => {
        factoryCalled = true;
        expect(typeof app.use).toBe("function");
        expect(typeof app.listen).toBe("function");
        factoryAgent = supertest.agent(app);
        return factoryAgent;
      },
    };

    const agent = await expectQueryFromRoot(cfg, ["", "world"]);
    await cleanupBunGraphQLTestAgent(agent);
    expect(factoryCalled).toBe(true);
    expect(agent).toBe(factoryAgent);
  });
});

test("Bun URL agents keep their loopback port until cleanup", async () => {
  await withBunRuntime(async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: { hello: { type: GraphQLString, resolve: () => "world" } },
      }),
    });
    let listener: Server | undefined;
    const cfg: queryRootConfig = {
      schema,
      args: {},
      root: "hello",
      init(app) {
        app.use((req, _res, next) => {
          listener = (req.socket as typeof req.socket & { server: Server }).server;
          next();
        });
      },
      bunTest({ url }) {
        expect(new URL(url).hostname).toBe("127.0.0.1");
        return supertest.agent(url);
      },
    };
    const agent = await expectQueryFromRoot(cfg, ["", "world"]);
    try {
      expect(listener?.address()).toMatchObject({ address: "127.0.0.1" });
      await expectQueryFromRoot({ ...cfg, test: agent }, ["", "world"]);
    } finally {
      await cleanupBunGraphQLTestAgent(agent);
    }
    expect(listener?.listening).toBe(false);
  });
});

interface Node {
  id: string;
}

class Address implements Node {
  id: string;
  street: string;
  city: string;
  state: string;
  zipCode: string;
  apartment?: string | null;
}

enum DayOfWeek {
  Sunday = "Sunday",
  Monday = "Monday",
  Tuesday = "Tuesday",
  Wednesday = "Wednesday",
  Thursday = "Thursday",
  Friday = "Friday",
  Saturday = "Saturday",
}

class User implements Node {
  id: string;
  firstName: string;
  lastName: string;
  address?: Address | null;
  contacts?(arg: {
    first?: number;
    domain?: string;
    lastName?: string;
  }): Contact[];
  nicknames?: string[] | null;
  daysOff: DayOfWeek[];
}

class Contact implements Node {
  id: string;
  firstName: string;
  lastName: string;
  emailAddress: string;
  phoneNumber: string;
}

export const names: Partial<Pick<Contact, "firstName" | "lastName">>[] = [
  {
    firstName: "Robb",
    lastName: "Stark",
  },
  {
    firstName: "Sansa",
    lastName: "Stark",
  },
  {
    firstName: "Arya",
    lastName: "Stark",
  },
  {
    firstName: "Bran",
    lastName: "Stark",
  },
  {
    firstName: "Rickon",
    lastName: "Stark",
  },
  {
    firstName: "Jon",
    lastName: "Snow",
  },
];

const NickNames = ["Lord Snow", "The Prince That was Promised"];
const weekends = [DayOfWeek.Saturday, DayOfWeek.Sunday];
const weekendsGQL = weekends.map((v) => v.toUpperCase());

function getUser(id: string): User {
  const result = new User();
  result.id = id;
  result.firstName = "Jon";
  result.lastName = "Snow";
  result.daysOff = weekends;

  let num = parseInt(id, 0) || 0;
  if (num % 2 == 0) {
    result.address = {
      id: "23",
      street: "1 main street",
      city: "San Francisco",
      state: "CA",
      zipCode: "94102",
    };
  }
  if (num % 10 == 0) {
    result.contacts = ({ first, domain, lastName }) => {
      let ret: Contact[] = [];
      if (domain || lastName) {
        for (let i = 0; i < names.length; i++) {
          const parts = domain ? domain.split(".") : [];
          const name = names[i];
          if (name.lastName === lastName || name.lastName === parts[0]) {
            ret.push({
              firstName: name.firstName!,
              lastName: name.lastName!,
              emailAddress: `${name.firstName}@${name.lastName}.com`,
              phoneNumber: "415-222-3322",
              id: (i + 1000).toString(),
            });
          }
        }
        return ret;
      }
      if (first === undefined) {
        first = names.length;
      }
      for (let i = 0; i < first; i++) {
        let idx = i % names.length;
        let name = names[idx]!;
        ret.push({
          firstName: name.firstName!,
          lastName: name.lastName!,
          emailAddress: `${name.firstName}@${name.lastName}.com`,
          phoneNumber: "415-222-3322",
          id: (i + 1000).toString(),
        });
      }
      return ret;
    };
  }

  if (num === 1001) {
    result.nicknames = NickNames;
  }
  return result;
}

function editUser(id: string, user: Partial<User>): User {
  const result = getUser(id);
  for (const k in user) {
    result[k] = user[k];
  }
  return result;
}

const addressType = new GraphQLObjectType({
  name: "Address",
  fields: {
    id: {
      type: new GraphQLNonNull(GraphQLID),
    },
    street: {
      type: new GraphQLNonNull(GraphQLString),
    },
    city: {
      type: new GraphQLNonNull(GraphQLString),
    },
    state: {
      type: new GraphQLNonNull(GraphQLString),
    },
    zipCode: {
      type: new GraphQLNonNull(GraphQLString),
    },
    apartment: {
      type: GraphQLString,
    },
  },
  interfaces: [GraphQLNodeInterface],
});

const contactType = new GraphQLObjectType({
  name: "ContactType",
  fields: {
    id: {
      type: new GraphQLNonNull(GraphQLID),
    },
    firstName: {
      type: GraphQLString,
    },
    lastName: {
      type: GraphQLString,
    },
    emailAddress: {
      type: GraphQLString,
    },
    phoneNumber: {
      type: GraphQLString,
    },
  },
  interfaces: [GraphQLNodeInterface],
});

const dayOfWeekType = new GraphQLEnumType({
  name: "DayOfWeek",
  values: {
    MONDAY: {
      value: DayOfWeek.Monday,
    },
    TUESDAY: {
      value: DayOfWeek.Tuesday,
    },
    WEDNESDAY: {
      value: DayOfWeek.Wednesday,
    },
    THURSDAY: {
      value: DayOfWeek.Thursday,
    },
    FRIDAY: {
      value: DayOfWeek.Friday,
    },
    SATURDAY: {
      value: DayOfWeek.Saturday,
    },
    SUNDAY: {
      value: DayOfWeek.Sunday,
    },
  },
});

const userType = new GraphQLObjectType({
  name: "User",
  fields: {
    id: {
      type: new GraphQLNonNull(GraphQLID),
    },
    firstName: {
      type: GraphQLString,
    },
    lastName: {
      type: GraphQLString,
    },
    address: {
      type: addressType,
    },
    contacts: {
      type: new GraphQLList(contactType),
      args: {
        first: {
          type: GraphQLInt,
        },
        domain: {
          type: GraphQLString,
        },
        lastName: {
          type: GraphQLString,
        },
      },
    },
    nicknames: {
      type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
    },
    daysOff: {
      type: new GraphQLList(new GraphQLNonNull(dayOfWeekType)),
    },
  },
  interfaces: [GraphQLNodeInterface],
  isTypeOf(obj, context) {
    const isUser = obj instanceof User;
    return context.async ? Promise.resolve(isUser) : isUser;
  },
});

const userPayloadType = new GraphQLObjectType({
  name: "UserPayload",
  fields: {
    user: {
      type: new GraphQLNonNull(userType),
    },
  },
});

const viewerType = new GraphQLObjectType({
  name: "Viewer",
  fields: {
    user: {
      type: new GraphQLNonNull(userType),
    },
  },
});

const rootQuery = new GraphQLObjectType({
  name: "RootQueryType",
  fields: {
    user: {
      args: {
        id: {
          type: new GraphQLNonNull(GraphQLID),
        },
      },
      type: userType,
      resolve(_source, { id }) {
        return getUser(id);
      },
    },
    node: {
      args: {
        id: {
          type: new GraphQLNonNull(GraphQLID),
        },
      },
      type: GraphQLNodeInterface,
      resolve(_source, { id }) {
        return getUser(id);
      },
    },
  },
});

const rootQueryReturnList = new GraphQLObjectType({
  name: "RootQueryType",
  fields: {
    user: {
      args: {
        id: {
          type: new GraphQLNonNull(GraphQLID),
        },
      },
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(userType))),
      resolve(_source, { id }) {
        return [getUser(id)];
      },
    },
    node: {
      args: {
        id: {
          type: new GraphQLNonNull(GraphQLID),
        },
      },
      type: GraphQLNodeInterface,
      resolve(_source, { id }) {
        return getUser(id);
      },
    },
  },
});

const viewerRootQuery = new GraphQLObjectType({
  name: "RootQueryType",
  fields: {
    viewer: {
      type: viewerType,
      resolve() {
        return {
          user: getUser("20"),
        };
      },
    },
  },
});

describe("query with args", () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  test("simple. no nulls", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "1",
      },
      root: "user",
    };

    await expectQueryFromRoot(
      cfg,
      ["id", "1"],
      ["firstName", "Jon"],
      ["lastName", "Snow"],
    );
  });

  test("with nullable root paths", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "1",
      },
      nullQueryPaths: ["address"],
      root: "user",
    };

    await expectQueryFromRoot(cfg, ["id", "1"], ["address.id", null]);
  });

  test("with nullable sub-parts", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "2",
      },
      root: "user",
    };

    await expectQueryFromRoot(
      cfg,
      ["id", "2"],
      ["firstName", "Jon"],
      ["lastName", "Snow"],
      ["address.id", "23"],
      ["address.street", "1 main street"],
      ["address.state", "CA"],
      ["address.zipCode", "94102"],
      ["address.apartment", null],
    );
  });

  test("with object passed", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "2",
      },
      root: "user",
    };

    await expectQueryFromRoot(cfg, [
      // TODO right now this is empty string, is there a better API for this?
      "",
      {
        id: "2",
        firstName: "Jon",
        lastName: "Snow",
        address: {
          id: "23",
          street: "1 main street",
          state: "CA",
          zipCode: "94102",
          apartment: null,
        },
      },
    ]);
  });
});

test("mutation with args", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
    mutation: new GraphQLObjectType({
      name: "RootMutationType",
      fields: {
        userEdit: {
          args: {
            id: {
              type: new GraphQLNonNull(GraphQLID),
            },
            firstName: {
              type: GraphQLString,
            },
            lastName: {
              type: GraphQLString,
            },
          },
          type: userType,
          resolve(_source, { id, ...args }) {
            return editUser(id, args);
          },
        },
      },
    }),
  });

  const cfg: mutationRootConfig = {
    schema: schema,
    args: {
      id: "1",
      firstName: "Aegon",
      lastName: "Targaryen",
    },
    mutation: "userEdit",
    disableInputWrapping: true,
  };

  // mutation query
  await expectMutation(
    cfg,
    ["id", "1"],
    ["firstName", "Aegon"],
    ["lastName", "Targaryen"],
  );
});

test("with async callback", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "1",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "1"],
    ["firstName", "Jon"],
    [
      "lastName",
      async (arg) => {
        await new Promise((resolve, reject) => {
          setTimeout(() => resolve(null), 10);
        });
      },
    ],
  );
});

test("query with nested args", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "10"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["contacts(first: 2)[0].firstName", "Robb"],
    ["contacts(first: 2)[0].lastName", "Stark"],
    ["contacts(first: 2)[0].emailAddress", "Robb@Stark.com"],
    ["contacts(first: 2)[1].firstName", "Sansa"],
    ["contacts(first: 2)[1].lastName", "Stark"],
    ["contacts(first: 2)[1].emailAddress", "Sansa@Stark.com"],
  );
});

test("query with args. extra variables", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    extraVariables: {
      domain: {
        value: "Snow.com",
        graphqlType: "String",
      },
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "10"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["contacts(domain: $domain)[0].firstName", "Jon"],
    ["contacts(domain: $domain)[0].lastName", "Snow"],
    ["contacts(domain: $domain)[0].emailAddress", "Jon@Snow.com"],
  );
});

test("query with alias", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "10"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    [
      `contacts_stark:contacts(lastName: "Stark"){ firstName,lastName,emailAddress}`,
      function (val) {
        expect(val.length).toBe(5);
      },
      "contacts_stark",
    ],
    [
      `contacts_snow:contacts(lastName: "Snow"){ firstName,lastName,emailAddress}`,
      function (val) {
        expect(val.length).toBe(1);
      },
      "contacts_snow",
    ],
  );
});

test("query with object values", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "10"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    [
      // this is better because we don't have to write complex things many times
      "contacts(first: 5)",
      [
        {
          firstName: "Robb",
          lastName: "Stark",
          emailAddress: "Robb@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Sansa",
          lastName: "Stark",
          emailAddress: "Sansa@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Arya",
          lastName: "Stark",
          emailAddress: "Arya@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Bran",
          lastName: "Stark",
          emailAddress: "Bran@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Rickon",
          lastName: "Stark",
          emailAddress: "Rickon@Stark.com",
          phoneNumber: "415-222-3322",
        },
      ],
    ],
    [
      "address",
      {
        id: "23",
        street: "1 main street",
        state: "CA",
        zipCode: "94102",
        apartment: null,
      },
    ],
    ["nicknames", null],
    ["daysOff", weekendsGQL],
  );
});

// top level returns list version of ^
test("list type returned with nested objects", async () => {
  const schema = new GraphQLSchema({
    query: rootQueryReturnList,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["[0].id", "10"],
    ["[0].firstName", "Jon"],
    ["[0].lastName", "Snow"],
    [
      // this is better because we don't have to write complex things many times
      "[0].contacts(first: 5)",
      [
        {
          firstName: "Robb",
          lastName: "Stark",
          emailAddress: "Robb@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Sansa",
          lastName: "Stark",
          emailAddress: "Sansa@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Arya",
          lastName: "Stark",
          emailAddress: "Arya@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Bran",
          lastName: "Stark",
          emailAddress: "Bran@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Rickon",
          lastName: "Stark",
          emailAddress: "Rickon@Stark.com",
          phoneNumber: "415-222-3322",
        },
      ],
    ],
    [
      "[0].address",
      {
        id: "23",
        street: "1 main street",
        state: "CA",
        zipCode: "94102",
        apartment: null,
      },
    ],
    ["[0].nicknames", null],
    ["[0].daysOff", weekendsGQL],
  );
});

test("mutation with nested objects", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
    mutation: new GraphQLObjectType({
      name: "RootMutationType",
      fields: {
        userEdit: {
          args: {
            id: {
              type: new GraphQLNonNull(GraphQLID),
            },
            firstName: {
              type: GraphQLString,
            },
            lastName: {
              type: GraphQLString,
            },
          },
          type: new GraphQLNonNull(userPayloadType),
          resolve(_source, { id, ...args }) {
            return {
              user: editUser(id, args),
            };
          },
        },
      },
    }),
  });

  const cfg: mutationRootConfig = {
    schema: schema,
    args: {
      id: "1",
      firstName: "Aegon",
      lastName: "Targaryen",
    },
    mutation: "userEdit",
    disableInputWrapping: true,
  };

  // mutation query
  await expectMutation(
    cfg,
    ["user.id", "1"],
    ["user.firstName", "Aegon"],
    ["user.lastName", "Targaryen"],
    ["user.daysOff", weekendsGQL],
  );
});

test("query scalar list", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "1001",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "1001"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["nicknames", NickNames],
  );
});

test("query enum list", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "1001",
    },
    root: "user",
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "1001"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["daysOff", weekendsGQL],
  );
});

test("nested query with object values", async () => {
  const schema = new GraphQLSchema({
    query: viewerRootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {},
    root: "viewer",
  };

  await expectQueryFromRoot(
    cfg,
    ["user.id", "20"],
    ["user.firstName", "Jon"],
    ["user.lastName", "Snow"],
    // TODO would be nice for this to be a partial query but not there yet
    // [
    //   "user",
    //   {
    //     id: "20",
    //     firstName: "Jon",
    //     lastName: "Snow",
    //   },
    // ],
    [
      "user.contacts(first: 5)",
      [
        {
          firstName: "Robb",
          lastName: "Stark",
          emailAddress: "Robb@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Sansa",
          lastName: "Stark",
          emailAddress: "Sansa@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Arya",
          lastName: "Stark",
          emailAddress: "Arya@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Bran",
          lastName: "Stark",
          emailAddress: "Bran@Stark.com",
          phoneNumber: "415-222-3322",
        },
        {
          firstName: "Rickon",
          lastName: "Stark",
          emailAddress: "Rickon@Stark.com",
          phoneNumber: "415-222-3322",
        },
      ],
    ],
  );
});

test("nullQueryPaths with nullable list contents", async () => {
  const rootQuery = new GraphQLObjectType({
    name: "RootQueryType",
    fields: {
      users: {
        args: {
          ids: {
            type: new GraphQLNonNull(
              new GraphQLList(new GraphQLNonNull(GraphQLID)),
            ),
          },
        },
        type: new GraphQLNonNull(new GraphQLList(userType)),
        resolve(_source, { ids }) {
          let ret: (User | null)[] = [];
          for (const id of ids) {
            let num = parseInt(id, 0) || 0;
            if (num % 2 == 0) {
              ret.push(null);
            } else {
              ret.push(getUser(id));
            }
          }
          return ret;
        },
      },
    },
  });
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  let cfg: queryRootConfig = {
    schema: schema,
    args: {
      ids: ["1", "2"],
    },
    root: "users",
    nullQueryPaths: ["[1]"],
  };

  await expectQueryFromRoot(
    cfg,
    ["[0].id", "1"],
    ["[0].firstName", "Jon"],
    ["[0].lastName", "Snow"],
    ["[1].id", null],
    ["[1].firstName", null],
    ["[1].lastName", null],
  );

  // non-nullQuery paths way of doing it
  cfg = {
    schema: schema,
    args: {
      ids: ["1", "2"],
    },
    root: "users",
  };

  await expectQueryFromRoot(cfg, [
    "",
    [
      {
        id: "1",
        firstName: "Jon",
        lastName: "Snow",
      },
      null,
    ],
  ]);
});

test("nullQueryPaths with nullable list", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "1",
    },
    root: "user",
    nullQueryPaths: ["contacts"],
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "1"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["contacts(first: 2)[0].firstName", null],
    ["contacts(first: 2)[0].lastName", null],
    ["contacts(first: 2)[0].emailAddress", null],
  );
});

test("undefinedQueryPaths", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "user",
    undefinedQueryPaths: ["contacts"],
  };

  await expectQueryFromRoot(
    cfg,
    ["id", "10"],
    ["firstName", "Jon"],
    ["lastName", "Snow"],
    ["contacts(first: 0)[0].firstName", undefined],
  );
});

describe("inline fragments", () => {
  const rootQuery = new GraphQLObjectType({
    name: "RootQueryType",
    fields: {
      node: {
        args: {
          id: {
            type: new GraphQLNonNull(GraphQLID),
          },
        },
        type: GraphQLNodeInterface,
        resolve(_source, { id }) {
          return getUser(id);
        },
      },
    },
  });

  const schema = new GraphQLSchema({
    query: rootQuery,
    types: [userType, contactType, addressType],
  });

  const cfg: queryRootConfig = {
    schema: schema,
    args: {
      id: "10",
    },
    root: "node",
  };

  test("basic", async () => {
    await expectQueryFromRoot(cfg, [
      "...on User",
      {
        id: "10",
        firstName: "Jon",
        lastName: "Snow",
      },
    ]);
  });

  test("list", async () => {
    let cfg2 = {
      ...cfg,
      args: {
        id: "1001",
      },
    };
    await expectQueryFromRoot(cfg2, [
      "...on User",
      {
        id: "1001",
        firstName: "Jon",
        lastName: "Snow",
        nicknames: NickNames,
      },
    ]);
  });

  test("enum list", async () => {
    const cfg2 = {
      ...cfg,
      args: {
        id: "1001",
      },
    };
    await expectQueryFromRoot(cfg2, [
      "...on User",
      {
        id: "1001",
        firstName: "Jon",
        lastName: "Snow",
        daysOff: weekendsGQL,
      },
    ]);
  });

  test("inline fragment root", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "10",
      },
      root: "node",
      inlineFragmentRoot: "User",
    };

    await expectQueryFromRoot(
      cfg,
      ["id", "10"],
      ["firstName", "Jon"],
      ["lastName", "Snow"],
    );
  });

  test("inline fragment root with list", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "1001",
      },
      root: "node",
      inlineFragmentRoot: "User",
    };

    await expectQueryFromRoot(
      cfg,
      ["id", "1001"],
      ["firstName", "Jon"],
      ["lastName", "Snow"],
      ["nicknames", NickNames],
    );
  });

  test("inline fragment root with enum list", async () => {
    const cfg: queryRootConfig = {
      schema: schema,
      args: {
        id: "1001",
      },
      root: "node",
      inlineFragmentRoot: "User",
    };

    await expectQueryFromRoot(
      cfg,
      ["id", "1001"],
      ["firstName", "Jon"],
      ["lastName", "Snow"],
      ["daysOff", weekendsGQL],
    );
  });
});

describe("file upload", () => {
  async function readStream(file): Promise<string> {
    return text(file.createReadStream());
  }

  const fileContents = ["col1,col2", "data1,data2"].join("\n");
  const paths = ["foo.csv", "foo2.csv"];

  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "RootQueryType",
      fields: {
        hello: {
          type: GraphQLString,
          resolve() {
            return "world";
          },
        },
      },
    }),
    mutation: new GraphQLObjectType({
      name: "RootMutationType",
      fields: {
        fileUpload: {
          type: new GraphQLNonNull(GraphQLBoolean),
          args: {
            file: {
              type: new GraphQLNonNull(GraphQLUpload),
            },
          },
          async resolve(src, args) {
            const file = await args.file;

            const data = await readStream(file);
            if (data !== fileContents) {
              throw new Error(`invalid file sent`);
            }

            return true;
          },
        },
        fileUploadMultiple: {
          type: new GraphQLNonNull(GraphQLBoolean),
          args: {
            files: {
              type: new GraphQLNonNull(
                new GraphQLList(new GraphQLNonNull(GraphQLUpload)),
              ),
            },
          },
          async resolve(src, args) {
            await Promise.all(
              args.files.map(async (f) => {
                const file = await f;
                const data = await readStream(file);
                if (data !== fileContents) {
                  throw new Error(`invalid file sent`);
                }
                return data;
              }),
            );

            return true;
          },
        },
      },
    }),
  });

  beforeAll(() => {
    paths.forEach((path) =>
      fs.writeFileSync(path, fileContents, {
        encoding: "utf-8",
      }),
    );
  });

  afterAll(() => {
    paths.forEach((path) => fs.unlinkSync(path));
  });

  test("file path", async () => {
    await expectMutation(
      {
        schema: schema,
        mutation: "fileUpload",
        args: {
          file: "foo.csv",
        },
        disableInputWrapping: true,
        customHandlers: [
          graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
        ],
      },
      [".", true],
    );
  });

  test("with stream", async () => {
    await expectMutation(
      {
        schema: schema,
        mutation: "fileUpload",
        args: {
          file: fs.createReadStream("foo.csv"),
        },
        disableInputWrapping: true,
        customHandlers: [
          graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
        ],
      },
      [".", true],
    );
  });

  test("with buffer", async () => {
    await expectMutation(
      {
        schema: schema,
        mutation: "fileUpload",
        args: {
          file: fs.readFileSync("foo.csv"),
        },
        disableInputWrapping: true,
        customHandlers: [
          graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
        ],
      },
      [".", true],
    );
  });

  test.each([
    ["GraphQL-Require-Preflight", "false"],
    ["graphql-require-preflight", ""],
  ])("file upload preserves an explicit %s header", async (name, value) => {
    await expectMutation(
      {
        schema,
        mutation: "fileUpload",
        args: { file: Buffer.from(fileContents) },
        disableInputWrapping: true,
        headers: { [name]: value },
        customHandlers: [graphqlUploadExpress({ schema })],
        expectedStatus: 403,
        expectedError: /GraphQL-Require-Preflight/,
      },
      [".", true],
    );
  });

  test("no graphqlUploadExpress", async () => {
    await expectMutation(
      {
        schema: schema,
        mutation: "fileUpload",
        args: {
          file: "foo.csv",
        },
        disableInputWrapping: true,
        // Without an upload parser, GraphQL can return 400 while Supertest is
        // still writing the file. Drain the multipart body without parsing it.
        customHandlers: [
          (req, _res, next) => {
            req.once("end", next);
            req.resume();
          },
        ],
        expectedStatus: 400,
        expectedError: /Must provide query string/,
      },
      [".", true],
    );
  });

  test("multiple files", async () => {
    await expectMutation(
      {
        schema: schema,
        mutation: "fileUploadMultiple",
        args: {
          files: paths,
        },
        disableInputWrapping: true,
        customHandlers: [
          graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
        ],
      },
      [".", true],
    );
  });
});

test("false boolean", async () => {
  const schema = new GraphQLSchema({
    query: rootQuery,
    mutation: new GraphQLObjectType({
      name: "RootMutationType",
      fields: {
        userEdit: {
          args: {
            id: {
              type: new GraphQLNonNull(GraphQLID),
            },
            firstName: {
              type: GraphQLString,
            },
            lastName: {
              type: GraphQLString,
            },
            log: {
              type: GraphQLBoolean,
            },
          },
          type: userType,
          resolve(_source, { id, ...args }) {
            return editUser(id, args);
          },
        },
      },
    }),
  });

  const cfg: mutationRootConfig = {
    schema: schema,
    args: {
      id: "1",
      firstName: "Aegon",
      lastName: "Targaryen",
      log: false,
    },
    mutation: "userEdit",
    disableInputWrapping: true,
  };

  // mutation query
  await expectMutation(
    cfg,
    ["id", "1"],
    ["firstName", "Aegon"],
    ["lastName", "Targaryen"],
  );
});

test("custom server", async () => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "RootQueryType",
      fields: {
        hello: {
          type: GraphQLString,
          resolve() {
            return "world";
          },
        },
      },
    }),
  });

  const app = express();
  app.use(express.json());
  app.use("/custom_graphql", async (req, res) => {
    const { operationName, query, variables } = getGraphQLParameters(req);
    const result = await processRequest({
      operationName,
      query,
      variables,
      request: req,
      schema,
      contextFactory: async () => {
        return buildContext(req, res);
      },
    });
    await sendResult(result, res);
  });

  app.use("/hello", async (req, res) => res.json({ world: true }));

  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const r = await supertest(listener).get("/hello").send();
    expect(r.error).toBe(false);
    expect(r.body).toStrictEqual({ world: true });
  } finally {
    listener.close();
  }

  await expectQueryFromRoot(
    {
      schema,
      server: app,
      graphQLPath: "/custom_graphql",
      args: {},
      root: "hello",
    },
    ["", "world"],
  );

  // content type error because we tried to hit /graphql even though doesn't exist
  await expect(
    expectQueryFromRoot(
      {
        schema,
        server: app,
        args: {},
        root: "hello",
      },
      ["", "world"],
    ),
  ).rejects.toThrow('"Content-Type" matching /json/');
});
