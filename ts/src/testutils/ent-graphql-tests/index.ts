// NB: this is copied from ent-graphql-tests package until I have time to figure out how to share code here effectively
// the circular dependencies btw this package and ent-graphql-tests seems to imply something needs to change
import { once } from "node:events";
import { createServer, type RequestListener, Server } from "node:http";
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

const bunAgentServerClose = Symbol("bunAgentServerClose");
const bunAgentServerCleanups = new Set<() => Promise<void>>();
let bunAgentServerCleanupRegistered = false;

function registerBunAgentServerCleanup(cleanup: () => Promise<void>) {
  let cleanupPromise: Promise<void> | undefined;
  const cleanupOnce = () => {
    cleanupPromise = cleanupPromise || cleanup();
    return cleanupPromise;
  };
  bunAgentServerCleanups.add(cleanupOnce);

  const afterAllFn = (globalThis as { afterAll?: (fn: () => any) => void })
    .afterAll;
  if (!bunAgentServerCleanupRegistered && typeof afterAllFn === "function") {
    bunAgentServerCleanupRegistered = true;
    afterAllFn(async () => {
      const cleanups = [...bunAgentServerCleanups];
      bunAgentServerCleanups.clear();
      await Promise.all(cleanups.map((cleanup) => cleanup()));
    });
  }
  return cleanupOnce;
}

export async function cleanupBunGraphQLTestAgent(agent: any) {
  const cleanup = agent?.[bunAgentServerClose];
  if (cleanup) {
    await cleanup();
  }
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

// Supertest connects to 127.0.0.1 but auto-listens on a wildcard. On macOS
// another IPv4 listener can own the same port and receive our request.
const targets = new WeakMap<supertest.Agent, RequestListener | Server>();

function loopbackPort(srv: Server) {
  const address = srv.address();
  if (
    !address ||
    typeof address === "string" ||
    address.address !== "127.0.0.1"
  ) {
    throw new Error("GraphQL tests require a server bound to 127.0.0.1");
  }
  return address.port;
}

function closeServer(srv: Server) {
  return new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
}

// Requests using the same explicit server share its parser, hooks and listener.
// Only the final user of a listener we started may close it.
const active = new WeakMap<
  Server,
  { ready: Promise<unknown>; users: number }
>();

async function listen(srv: Server, restart = false) {
  let entry = active.get(srv);
  if (!entry) {
    if (srv.listening && !restart) {
      loopbackPort(srv);
      return;
    }
    const bind = () => once(srv.listen(0, "127.0.0.1"), "listening");
    entry = { ready: restart ? closeServer(srv).then(bind) : bind(), users: 0 };
    active.set(srv, entry);
  }
  entry.users++;
  try {
    await entry.ready;
  } catch (error) {
    active.delete(srv);
    throw error;
  }
  return async () => {
    if (--entry.users === 0) {
      active.delete(srv);
      await closeServer(srv);
    }
  };
}

// supertest.agent(expressApp) wraps the app in an HTTP server. Its first
// ordinary request may already have started that server on a wildcard.
function expressHandler(srv: Server) {
  const handlers = srv.listeners("request");
  const app = handlers[0] as Express | undefined;
  if (
    handlers.length === 1 &&
    typeof app?.use === "function" &&
    typeof app.listen === "function"
  ) {
    return app;
  }
}

async function prepareRequest(client: supertest.Agent, path: string) {
  const app = (client as { app?: Server | string }).app;
  let target = targets.get(client);
  let restart = false;
  if (!target && app instanceof Server) {
    // Let an ordinary request created alongside this query claim its own
    // listener before starting an asynchronous bind on an external agent.
    if (!app.listening) {
      await Promise.resolve();
    }
    const address = app.address();
    const wildcard =
      address &&
      typeof address !== "string" &&
      (address.address === "::" || address.address === "0.0.0.0");
    target = wildcard ? (expressHandler(app) ?? app) : app;
  }

  // A plain supertest(target) hides its target until we construct the Test.
  // Constructing a Test sends nothing, but can start a wildcard listener.
  if (!target) {
    const request = client.post(path);
    if (typeof request.app === "string") {
      return { client, request, cleanup: undefined };
    }
    const srv = request.app as Server;
    if (!srv || typeof srv.address !== "function") {
      throw new Error("Cannot determine the Supertest server address");
    }
    if ((request as { _server?: Server })._server !== srv) {
      loopbackPort(srv);
      return { client, request, cleanup: undefined };
    }
    // Supertest started this listener. Reopen the actual server on loopback
    // and construct a fresh request for the port assigned there.
    restart = true;
    target = srv;
    targets.set(client, srv);
  }

  const srv = typeof target === "function" ? createServer(target) : target;
  const cleanup = await listen(srv, restart);
  try {
    // Session agents read this.app when constructing a request. Inherit the
    // cookie jar and defaults without changing the ordinary HTTP client.
    const requestClient: supertest.Agent =
      app === srv
        ? client
        : app instanceof Server
          ? Object.create(client, { app: { value: srv } })
          : supertest(srv);
    return { client, request: requestClient.post(path), cleanup };
  } catch (error) {
    await cleanup?.();
    throw error;
  }
}

async function getTestAgent(config: queryConfig) {
  const path = config.graphQLPath || "/graphql";
  let client: supertest.Agent;
  if (config.test && typeof config.test !== "function") {
    client = config.test;
  } else {
    const app = config.server ?? server(config);
    if (process.versions.bun && config.bunTest) {
      // A URL-backed Bun agent needs the same port until explicit cleanup.
      const srv = typeof app === "function" ? createServer(app) : app;
      const close = await listen(srv);
      try {
        const port = loopbackPort(srv);
        config.test?.(app);
        client = config.bunTest({
          app,
          url: `http://127.0.0.1:${port}`,
        });
        const prepared = await prepareRequest(client, path);
        if (close) {
          (client as any)[bunAgentServerClose] =
            registerBunAgentServerCleanup(close);
        }
        return prepared;
      } catch (err) {
        await close?.();
        throw err;
      }
    }
    if (config.test) {
      if (app.listening) {
        loopbackPort(app);
      }
      client = config.test(app);
      if (!client) {
        throw new Error("config.test must return a supertest agent");
      }
      if (app instanceof Server && (client as { app?: Server }).app === app) {
        targets.set(client, app);
      }
    } else {
      client = supertest(app);
      // Plain supertest(app) keeps the target private.
      if (typeof app === "function" || app instanceof Server || app.listening) {
        targets.set(client, app);
      }
    }
  }
  return prepareRequest(client, path);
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
  test?: supertest.Agent | ((express: Express) => supertest.Agent);
  // Use a persistent listening URL for Bun-specific agent setup.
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
  /** Pass an Express app or an HTTP server. Existing listeners must bind to 127.0.0.1. */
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
  const { client: st, request, cleanup } = await getTestAgent(config);
  let res: supertest.Response;
  try {
    res = await makeGraphQLRequest(request, config, q, fieldArgs).expect(
      "Content-Type",
      /json/,
    );
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
  if (config.debugMode) {
    console.log(inspect(res.body, false, 3));
  }
  // if there's a callback, let everything be done there and we're done
  if (config.callback) {
    config.callback(res);
    return st;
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
    return st;
  }
  let data = res.body.data;
  let result = data[config.root];

  if (config.rootQueryNull) {
    expect(result, "root query wasn't null").toBe(null);
    return st;
  }

  // special case. TODO needs to be handled better
  if (options.length === 1) {
    const parts = splitPath(options[0][0]);
    if (parts.length == 1 && parts[0] === "") {
      expect(options[0][1]).toStrictEqual(result);
      return st;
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
          return st;
        }

        if (undefinedParts.length === i + 1) {
          expect(
            current,
            `path ${undefinedPath} expected to be undefined`,
          ).toBe(undefined);
          return st;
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
  return st;
}
