// NB: this is copied from ent-graphql-tests package until I have time to figure out how to share code here effectively
// the circular dependencies btw this package and ent-graphql-tests seems to imply something needs to change
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:net";
import express, { Express, RequestHandler } from "express";
import {
  GraphQLArgument,
  GraphQLField,
  GraphQLFieldMap,
  GraphQLSchema,
  GraphQLType,
} from "graphql";
import type { GraphQLObjectType } from "graphql";
import {
  ExecutionContext,
  getGraphQLParameters,
  processRequest,
  sendResult,
} from "graphql-helix";
import { IncomingHttpHeaders } from "http";
import supertest from "supertest";
import { inspect } from "util";
import { buildContext, registerAuthHandler } from "../../auth";
import { Viewer } from "../../core/base";

type Cleanup = () => Promise<void>;
const sessions = new Map<supertest.Agent, Cleanup>();

/** Release the listener owned by a factory-created session. Safe to call twice. */
export async function cleanupGraphQLTestAgent(client: supertest.Agent) {
  const close = sessions.get(client);
  sessions.delete(client);
  await close?.();
}

// Preserve the original Bun cleanup API.
export const cleanupBunGraphQLTestAgent = cleanupGraphQLTestAgent;

// Jest loads a fresh module for each suite. Bun shares modules between files,
// so suites sharing a module can also register this hook in their test setup.
export async function cleanupGraphQLTestAgents() {
  await Promise.all(Array.from(sessions.keys(), cleanupGraphQLTestAgent));
}

if (typeof afterAll === "function") {
  afterAll(cleanupGraphQLTestAgents);
}

function server(config: queryConfig): Express {
  const viewer = config.viewer;
  if (viewer) {
    registerAuthHandler("viewer", {
      authViewer: async (_context) => {
        // TODO we want to use Context here in tests to get caching etc
        return viewer;
      },
    });
  }
  let app = express();
  if (config.init) {
    config.init(app);
  }
  // @ts-ignore something changed. come back
  app.use(express.json());

  let handlers = config.customHandlers || [];
  handlers.push(async (req, res) => {
    const { operationName, query, variables } = getGraphQLParameters(req);
    const result = await processRequest({
      operationName,
      query,
      variables,
      request: req,
      schema: config.schema,
      contextFactory: async (executionContext: ExecutionContext) => {
        // @ts-ignore something changed. come back
        return buildContext(req, res);
      },
    });
    // @ts-ignore something changed. come back
    await sendResult(result, res);
  });
  app.use(config.graphQLPath || "/graphql", ...handlers);

  return app;
}

// Bun can load GraphQL types from a different module realm than the schema under test,
// so constructor identity checks are not reliable here.
function isWrappingTypeLike(typ: any): typ is { ofType: any } {
  return !!typ && typeof typ === "object" && "ofType" in typ;
}

function isListTypeLike(typ: any): boolean {
  return (
    isWrappingTypeLike(typ) &&
    (typ.constructor?.name === "GraphQLList" || /^\[.*\]$/.test(String(typ)))
  );
}

function isObjectTypeLike(
  typ: any,
): typ is { getFields: () => GraphQLFieldMap<any, any> } {
  return (
    !!typ && typeof typ === "object" && typeof typ.getFields === "function"
  );
}

function isScalarTypeLike(typ: any): boolean {
  return (
    !!typ &&
    typeof typ === "object" &&
    typeof typ.serialize === "function" &&
    typeof typ.parseValue === "function" &&
    typeof typ.parseLiteral === "function"
  );
}

function isEnumTypeLike(typ: any): boolean {
  return (
    !!typ &&
    typeof typ === "object" &&
    typeof typ.getValues === "function" &&
    typeof typ.toConfig === "function"
  );
}

function getInnerType(typ, list) {
  if (isWrappingTypeLike(typ)) {
    if (isListTypeLike(typ)) {
      return getInnerType(typ.ofType, true);
    }
    return getInnerType(typ.ofType, list);
  }
  return [typ, list];
}

type BunTestTarget = {
  app: Express;
  url: string;
};

// Supertest always dials IPv4. A wildcard bind can select a port already
// occupied on IPv4 by another process on macOS.
const loopback = "127.0.0.1";

function loopbackPort(srv: Server) {
  const address = srv.address();
  if (!address || typeof address === "string" || address.address !== loopback) {
    throw new Error(
      "GraphQL tests require a server bound to 127.0.0.1. Bind shared Supertest servers before starting concurrent HTTP requests.",
    );
  }
  return address.port;
}

function closeServer(srv: Server) {
  return new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
}

// A plain supertest(server) hides its server until .post() starts listening.
// Serialize discovery through binding so another client cannot start a second
// listener during that transition. Requests run concurrently after startup.
let startup = Promise.resolve();
function prepareShared<T>(start: () => Promise<T>) {
  const result = startup.then(start);
  startup = result.then(
    () => {},
    () => {},
  );
  return result;
}

// A server absent from this map that is already listening belongs to the caller.
const listeners = new WeakMap<Server, { users: number }>();
async function acquire(srv: Server): Promise<Cleanup | undefined> {
  let entry = listeners.get(srv);
  if (!entry) {
    if (srv.listening) {
      loopbackPort(srv);
      return;
    }
    const ready = once(srv.listen(0, loopback), "listening");
    try {
      await ready;
      loopbackPort(srv);
    } catch (err) {
      if (srv.listening) {
        await closeServer(srv);
      }
      throw err;
    }
    entry = { users: 0 };
    listeners.set(srv, entry);
  } else {
    loopbackPort(srv);
  }
  entry.users++;
  return async () => {
    if (--entry.users === 0) {
      listeners.delete(srv);
      await closeServer(srv);
    }
  };
}

interface PreparedRequest {
  client: supertest.Agent;
  request: supertest.Test & { _server?: Server };
  cleanup?: Cleanup;
  session?: boolean;
}

async function onServer(srv: Server, make: () => PreparedRequest) {
  const cleanup = await acquire(srv);
  try {
    const prepared = make();
    const { request } = prepared;
    if (typeof request.app !== "string" && request.app !== srv) {
      if (request._server) {
        await closeServer(request._server);
      }
      throw new Error("Supertest must use the supplied loopback server or URL");
    }
    return { ...prepared, cleanup };
  } catch (err) {
    await cleanup?.();
    throw err;
  }
}

// Keep the original Test, including its HTTP/2 settings and any client defaults.
// Supertest 7 sets _server only when this very Test started a temporary listener.
async function plainRequest(
  client: supertest.Agent,
  path: string,
): Promise<PreparedRequest> {
  const request: PreparedRequest["request"] = client.post(path);
  const srv = request.app;
  if (typeof srv === "string") {
    return { client, request };
  }
  if (!srv || typeof srv === "function") {
    throw new Error("Cannot determine the Supertest server address");
  }
  if (request._server === srv) {
    // Transfer cleanup from Test.end() to the last GraphQL user of this server.
    delete request._server;
    await closeServer(srv);
    return onServer(srv, () => {
      request.url = request.serverAddress(srv, path);
      return { client, request };
    });
  }
  return onServer(srv, () => ({ client, request }));
}

function clientRequest(
  client: supertest.Agent,
  path: string,
  session: boolean,
) {
  // Session agents expose the original server. Bind it once before returning
  // the agent so ordinary requests can never take ownership of a pending bind.
  const target = (client as { app?: Server | string }).app;
  if (target && typeof target !== "string") {
    return prepareShared(() =>
      onServer(target, () => ({
        client,
        request: client.post(path),
        session,
      })),
    );
  }
  return prepareShared(() => plainRequest(client, path));
}

async function prepareRequest(config: queryConfig): Promise<PreparedRequest> {
  const path = config.graphQLPath || "/graphql";
  const factory = config.test;
  if (factory && typeof factory !== "function") {
    return clientRequest(factory, path, false);
  }
  const app = config.server ?? server(config);
  const bunTest = config.bunTest;
  if (process.versions.bun && bunTest) {
    const srv = typeof app === "function" ? createServer(app) : app;
    return prepareShared(() =>
      onServer(srv, () => {
        factory?.(app);
        const url = `http://${loopback}:${loopbackPort(srv)}`;
        const client = bunTest({ app, url });
        return { client, request: client.post(path), session: true };
      }),
    );
  }
  if (factory) {
    const client = factory(app);
    if (!client) {
      throw new Error("config.test must return a supertest agent");
    }
    return clientRequest(client, path, true);
  }

  const client = supertest(app);
  if (typeof app === "function") {
    // Private listener, independent of ordinary requests on the return value.
    const srv = createServer(app);
    return onServer(srv, () => ({
      client,
      request: supertest(srv).post(path),
    }));
  }
  if (typeof app === "string") {
    return { client, request: client.post(path) };
  }
  return prepareShared(() =>
    onServer(app, () => ({ client, request: client.post(path) })),
  );
}

function makeGraphQLRequest(
  request: supertest.Test,
  config: queryConfig,
  query: string,
  fieldArgs: Readonly<GraphQLArgument[]>,
): supertest.Test {
  let files = new Map();

  // handle files
  fieldArgs.forEach((fieldArg) => {
    let [typ, list] = getInnerType(fieldArg.type, false);

    if (isScalarTypeLike(typ) && typ.name == "Upload") {
      let value = config.args[fieldArg.name];
      if (list) {
        expect(Array.isArray(value)).toBe(true);
        // clone if we're going to make changes
        value = [...value];

        for (let i = 0; i < value.length; i++) {
          files.set(`${fieldArg.name}.${i}`, value[i]);
          value[i] = null;
        }
        config.args[fieldArg.name] = value;
      } else {
        files.set(fieldArg.name, value);
        config.args[fieldArg.name] = null;
      }
    }
  });

  let variables = {
    ...config.args,
  };
  for (const k in config.extraVariables) {
    variables[k] = config.extraVariables[k].value;
  }

  if (files.size) {
    let ret = request.set((config.headers || {}) as IncomingHttpHeaders);

    ret.field(
      "operations",
      JSON.stringify({
        query: query,
        variables: variables,
      }),
    );

    let m = {};
    let idx = 0;
    for (const [key] of files) {
      m[idx] = [`variables.${key}`];
      idx++;
    }

    ret.field("map", JSON.stringify(m));

    idx = 0;
    for (let [key, val] of files) {
      ret.attach(`${idx}`, val, key);
      idx++;
    }

    return ret;
  }
  return request
    .set((config.headers || {}) as IncomingHttpHeaders)
    .send({ query, variables });
}

function buildTreeFromQueryPaths(
  schema: GraphQLSchema,
  fieldType: GraphQLType,
  ...options: Option[]
) {
  let fields: GraphQLFieldMap<any, any>;
  const [typ] = getInnerType(fieldType, false);
  if (isObjectTypeLike(typ)) {
    fields = typ.getFields();
  }
  let topLevelTree = {};
  options.forEach((option) => {
    let path = option[0];
    let parts: string[] = [];
    let match = fragmentRegex.exec(path);
    if (match) {
      // fragment, keep the part of the fragment e.g. `...on User`, and then split the rest....
      parts = [match[0], ...match[2].split(".")];

      const typ = schema.getType(match[1]);
      if (!typ) {
        throw new Error(`can't find type for ${match[1]} in schema`);
      }
      if (isObjectTypeLike(typ)) {
        fields = typ.getFields();
      }
    } else {
      parts = splitPath(path);
    }

    let tree = topLevelTree;
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      // a list, remove the index in the list building part
      let idx = part.indexOf("[");
      if (idx !== -1) {
        part = part.substr(0, idx);
      }
      // if this part of the tree doesn't exist, put an empty node there
      if (tree[part] === undefined) {
        tree[part] = {};
      }
      if (part !== "") {
        tree = tree[part];
      }
      // TODO this needs to be aware of paths etc so this part works for complicated
      // cases but inlineFragmentRoot is a workaround for now.
      function handleSubtree(obj: {}, tree: {}, parts: string[]) {
        let parts2 = [...parts];
        if (Array.isArray(obj)) {
          for (const obj2 of obj) {
            handleSubtree(obj2, tree, parts2);
          }
          return;
        }
        for (const key in obj) {
          if (tree[key] === undefined) {
            tree[key] = {};
          }
          if (typeof obj[key] === "object") {
            let parts2 = [...parts, key];

            if (!scalarFieldAtLeaf(parts2)) {
              handleSubtree(obj[key], tree[key], parts2);
            }
          }
        }
      }

      function scalarFieldAtLeaf(pathFromRoot: string[]) {
        let root = fields;
        if (!root) {
          return false;
        }
        let subField: GraphQLField<any, any, any> | undefined;
        for (const p of pathFromRoot) {
          subField = root?.[p];
          if (subField) {
            [subField] = getInnerType(subField.type, false);
            if (isObjectTypeLike(subField)) {
              root = subField.getFields();
            }
          }
        }

        if (!subField) {
          return false;
        }
        return isScalarTypeLike(subField) || isEnumTypeLike(subField);
      }

      if (i === parts.length - 1 && typeof option[1] === "object") {
        if (!scalarFieldAtLeaf(parts)) {
          handleSubtree(option[1], tree, parts);
        }
      }
    }
  });
  return topLevelTree;
}

function constructQueryFromTreePath(treePath: {}) {
  let query: string[] = [];
  for (let key in treePath) {
    let value = treePath[key];
    let valueStr = constructQueryFromTreePath(value);
    if (!valueStr) {
      // leaf node
      query.push(key);
    } else {
      query.push(`${key}{${valueStr}}`);
    }
  }
  return query.join(",");
}

function expectQueryResult(
  schema: GraphQLSchema,
  fieldType: GraphQLType,
  ...options: Option[]
) {
  let topLevelTree = buildTreeFromQueryPaths(schema, fieldType, ...options);
  //  console.log(topLevelTree);

  let query = constructQueryFromTreePath(topLevelTree);

  //  console.log(query);
  return query;
}

export type Option = [string, any] | [string, any, string];

interface queryConfig {
  // if neither viewer nor init is passed, we end with a logged out viewer
  viewer?: Viewer;
  // to init express e.g. session, passport initialize etc
  init?: (app: Express) => void;
  /**
   * Factory-created sessions stay open until cleanupGraphQLTestAgent or suite teardown.
   * For external agents mixing HTTP and GraphQL, use a prebound loopback server or URL.
   */
  test?: supertest.Agent | ((express: Express) => supertest.Agent);
  // Bun supertest must target a listening URL; use this for Bun-specific agent setup.
  bunTest?: (target: BunTestTarget) => supertest.Agent;
  // TODO
  // if none indicated, defaults to logged out viewer
  schema: GraphQLSchema;
  headers?: object;
  debugMode?: boolean;
  args: {};
  // any variables in here get added to the query as `$foo`, in query you should use
  // $foo
  extraVariables?: {
    [key: string]: {
      graphqlType: string;
      value: string;
    };
  };
  expectedStatus?: number; // expected http status code
  expectedError?: string | RegExp; // expected error message
  // todo there can be more than one etc
  callback?: (res: supertest.Response) => void;
  inlineFragmentRoot?: string;
  customHandlers?: RequestHandler[];
  /** Bind shared HTTP servers to 127.0.0.1 before using them with Supertest. */
  server?: any;
  graphQLPath?: string;
}

export interface queryRootConfig extends queryConfig {
  root: string;
  rootQueryNull?: boolean;
  nullQueryPaths?: string[];
  undefinedQueryPaths?: string[];
}

export async function expectQueryFromRoot(
  config: queryRootConfig,
  ...options: Option[] // TODO queries? expected values
): Promise<supertest.Agent> {
  return expectFromRoot(
    {
      ...config,
      queryPrefix: "query",
      querySuffix: "Query",
      queryFN: config.schema.getQueryType(),
    },
    ...options,
  );
}

export interface mutationRootConfig extends queryConfig {
  mutation: string;
  disableInputWrapping?: boolean;
  nullQueryPaths?: string[];
  //  rootQueryNull?: boolean;
}

export async function expectMutation(
  config: mutationRootConfig,
  ...options: Option[]
): Promise<supertest.Agent> {
  // wrap args in input because we simplify the args for mutations
  // and don't require the input
  let args = config.args;
  if (!config.disableInputWrapping) {
    args = {
      input: args,
    };
  }

  return expectFromRoot(
    {
      ...config,
      args: args,
      root: config.mutation,
      queryPrefix: "mutation",
      querySuffix: "Mutation",
      queryFN: config.schema.getMutationType(),
    },
    ...options,
  );
}

interface rootConfig extends queryConfig {
  queryFN: GraphQLObjectType<any, any> | null | undefined;
  queryPrefix: string;
  root: string;
  querySuffix: string;
  rootQueryNull?: boolean;
  nullQueryPaths?: string[];
  undefinedQueryPaths?: string[];
}

const fragmentRegex = /^...on (\w+)(.*)/;

function splitPath(path: string) {
  // handle fragment queries. we don't want to compare against this when checking the result
  // but we'll make sure to send to server
  const match = fragmentRegex.exec(path);
  if (!match) {
    return path.split(".");
  }
  return match[2].split(".");
}

async function expectFromRoot(
  config: rootConfig,
  ...options: Option[]
): Promise<supertest.Agent> {
  let query = config.queryFN;
  let fields = query?.getFields();
  if (!fields) {
    // TODO custom error?
    throw new Error("schema doesn't have query or fields");
  }
  let field = fields[config.root];
  if (!field) {
    throw new Error(
      `could not find field ${config.root} in GraphQL query schema`,
    );
  }
  let fieldArgs = field.args;

  let queryParams: string[] = [];
  fieldArgs.forEach((fieldArg) => {
    const arg = config.args[fieldArg.name];
    // let the graphql runtime handle this (it may be optional for example)
    if (arg === undefined) {
      return;
    }
    queryParams.push(`$${fieldArg.name}: ${fieldArg.type}`);
  });

  // add extra variables in queryArgs...
  for (const key in config.extraVariables) {
    const v = config.extraVariables[key];
    queryParams.push(`$${key}: ${v.graphqlType}`);
  }

  let params: string[] = [];
  for (let key in config.args) {
    params.push(`${key}: $${key}`);
  }
  let fieldType: GraphQLType = field.type;
  if (config.inlineFragmentRoot) {
    const rootType = config.schema.getType(config.inlineFragmentRoot);
    if (!rootType) {
      throw new Error(
        `couldn't find inline fragment root ${config.inlineFragmentRoot} in the schema`,
      );
    }
    fieldType = rootType;
  }
  let q = expectQueryResult(config.schema, fieldType, ...options);
  let queryVar = "";
  let callVar = "";
  if (queryParams.length) {
    queryVar = `(${queryParams.join(",")})`;
  }
  if (params.length) {
    callVar = `(${params.join(",")})`;
  }
  let suffix = "";
  if (q) {
    // if no suffix part of query, don't put it there
    suffix = `{${q}}`;
  }
  if (config.inlineFragmentRoot) {
    suffix = `{...on ${config.inlineFragmentRoot}${suffix}}`;
  }
  q = `${config.queryPrefix} ${config.root}${config.querySuffix} ${queryVar} {
    ${config.root}${callVar} ${suffix}
  }`;

  if (config.debugMode) {
    console.log(q);
  }
  const { client, request, cleanup, session } = await prepareRequest(config);
  let keep = false;
  try {
    const res = await makeGraphQLRequest(request, config, q, fieldArgs).expect(
      "Content-Type",
      /json/,
    );
    await checkResponse(config, options, res);
    if (session && cleanup && !sessions.has(client)) {
      sessions.set(client, cleanup);
      keep = true;
    }
    return client;
  } finally {
    if (!keep) {
      await cleanup?.();
    }
  }
}

async function checkResponse(
  config: rootConfig,
  options: Option[],
  res: supertest.Response,
) {
  if (config.debugMode) {
    console.log(inspect(res.body, false, 3));
  }
  // if there's a callback, let everything be done there and we're done
  if (config.callback) {
    config.callback(res);
    return;
  }
  if (config.expectedStatus !== undefined) {
    expect(res.status).toBe(config.expectedStatus);
  } else {
    expect(
      res.ok,
      `expected ok response. instead got ${
        res.status
      } and result ${JSON.stringify(res.body)}`,
    );
  }

  // res.ok = true in graphql-helix when there's errors...
  // res.ok = false in express-graphql when there's errors...
  if (!res.ok || (res.body.errors && res.body.errors.length > 0)) {
    let errors: any[] = res.body.errors;
    expect(errors.length).toBeGreaterThan(0);

    if (config.expectedError) {
      // todo multiple errors etc
      expect(errors[0].message).toMatch(config.expectedError);
    } else {
      throw new Error(`unhandled error ${JSON.stringify(errors)}`);
    }
    return;
  }
  let data = res.body.data;
  let result = data[config.root];

  if (config.rootQueryNull) {
    expect(result, "root query wasn't null").toBe(null);
    return;
  }

  // special case. TODO needs to be handled better
  if (options.length === 1) {
    const parts = splitPath(options[0][0]);
    if (parts.length == 1 && parts[0] === "") {
      expect(options[0][1]).toStrictEqual(result);
      return;
    }
  }

  await Promise.all(
    options.map(async (option) => {
      const path = option[0];
      const expected = option[1];
      const alias = option[2];

      let nullPath: string | undefined;
      let nullParts: string[] = [];
      let undefinedPath: string | undefined;
      let undefinedParts: string[] = [];
      if (config.nullQueryPaths) {
        for (let i = 0; i < config.nullQueryPaths.length; i++) {
          if (path.startsWith(config.nullQueryPaths[i])) {
            nullPath = config.nullQueryPaths[i];
            nullParts = splitPath(nullPath);
            break;
          }
        }
      }
      if (config.undefinedQueryPaths) {
        for (let i = 0; i < config.undefinedQueryPaths.length; i++) {
          if (path.startsWith(config.undefinedQueryPaths[i])) {
            undefinedPath = config.undefinedQueryPaths[i];
            undefinedParts = splitPath(undefinedPath);
            break;
          }
        }
      }

      let parts = splitPath(alias ?? path);
      let current = result;

      // possible to make this smarter and better
      // e.g. when building up the tree above
      for (let i = 0; i < parts.length; i++) {
        let part = parts[i];
        let idx = part.indexOf("[");
        let listIdx: number | undefined;

        // list
        if (idx !== -1) {
          let endIdx = part.indexOf("]");
          if (endIdx === -1) {
            throw new Error(
              "can't have a beginning index without an end index",
            );
          }
          // get the idx we care about
          listIdx = parseInt(part.substr(idx + 1, endIdx - idx), 10);

          // update part
          part = part.substr(0, idx);
        }

        idx = part.indexOf("(");
        // function or arg call
        if (idx !== -1) {
          let endIdx = part.indexOf(")");
          if (endIdx === -1) {
            throw new Error(
              "can't have a beginning index without an end index",
            );
          }
          // update part
          part = part.substr(0, idx);
        }

        // "" as root is ok.
        if (part !== "") {
          current = current[part];
        }

        if (listIdx !== undefined && nullPath?.indexOf("[") !== -1) {
          current = current[listIdx];
        }

        // at the part of the path where it's expected to be null, confirm it is before proceeding
        if (nullParts.length === i + 1) {
          expect(current, `path ${nullPath} expected to be null`).toBe(null);
          return;
        }

        if (undefinedParts.length === i + 1) {
          expect(
            current,
            `path ${undefinedPath} expected to be undefined`,
          ).toBe(undefined);
          return;
        }

        if (listIdx !== undefined && nullPath?.indexOf("[") === -1) {
          current = current[listIdx];
        }

        if (i === parts.length - 1) {
          // leaf node, check the value
          if (typeof expected === "function") {
            // TODO eventually may need to batch this but fine for now
            await expected(current);
          } else {
            expect(
              current,
              `value of ${part} in path ${path} was not as expected`,
            ).toStrictEqual(expected);
          }
        } else {
          expect(
            part,
            `found undefined node in path ${path} at subtree ${part}`,
          ).not.toBe(undefined);
        }
      }
    }),
  );
}
