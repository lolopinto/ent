import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { request, type Server } from "node:http";
import { resolve } from "node:path";
import express from "express";
import supertest from "supertest";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { text } from "node:stream/consumers";
import {
  graphql,
  GraphQLInputObjectType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
} from "graphql";
import { createGraphQLFetchHandler } from "./fetch";
import { UploadFile } from "./upload_file";
import { mapUploads } from "./upload_map";
import { GraphQLUpload, graphqlUploadExpress, type FileUpload } from "./upload";

// A live client can use the same boundary format as Node’s FormData.
// The unfinished-request tests must still see upstream cancellation.
const boundary = "----formdata-undici-012345678901";
const headers = {
  "Content-Type": "multipart/form-data; boundary=" + boundary,
  "GraphQL-Require-Preflight": "true",
};
const operation = {
  query: "mutation Save($file: Upload!) { save(file: $file) }",
  variables: { file: null },
};
const map = { "0": ["variables.file"] };
const end = "--" + boundary + "--\r\n";
function field(name: string, value: unknown) {
  return (
    "--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="' +
    name +
    '"\r\n\r\n' +
    JSON.stringify(value) +
    "\r\n"
  );
}
function file(name: string, data: string) {
  return (
    "--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="' +
    name +
    '"; filename="example.csv"\r\nContent-Type: text/csv\r\n\r\n' +
    data +
    "\r\n"
  );
}
const prefix = field("operations", operation) + field("map", map);
const valid = prefix + file("0", "hello") + end;

function post(body: string | ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const init = {
    method: "POST",
    headers,
    body,
    signal,
    duplex: "half" as const,
  };
  return new Request("http://localhost/graphql", init);
}

function buildSchema(
  consume: (file: FileUpload) => Promise<string> = (f) =>
    text(f.createReadStream()),
) {
  const save = {
    type: GraphQLString,
    args: { file: { type: new GraphQLNonNull(GraphQLUpload) } },
    resolve: async (_: unknown, { file }: { file: Promise<FileUpload> }) =>
      consume(await file),
  };
  const input = new GraphQLInputObjectType({
    name: "FilesInput",
    fields: {
      files: { type: new GraphQLList(GraphQLUpload) },
      label: { type: GraphQLString },
    },
  });
  return new GraphQLSchema({
    query: new GraphQLObjectType({ name: "Query", fields: { save } }),
    mutation: new GraphQLObjectType({
      name: "Mutation",
      fields: {
        save,
        many: {
          type: GraphQLString,
          args: { input: { type: input } },
          async resolve(_, { input }) {
            // Read out of wire order and read the same file twice.
            const second = await input.files[1];
            const first = await input.files[0];
            const value = await new Response(second.stream()).text();
            const reads = await Promise.all([
              text(first.createReadStream()),
              new Response(first.stream()).text(),
            ]);
            return [value, ...reads].join(",");
          },
        },
      },
    }),
  });
}

const schema = buildSchema();
const handle = createGraphQLFetchHandler({ schema, uploads: {} });
test("multipart is opt-in and requires a preflight header", async () => {
  expect(
    (await createGraphQLFetchHandler({ schema })(post(valid))).status,
  ).toBe(415);
  const request = post(valid);
  request.headers.delete("GraphQL-Require-Preflight");
  expect((await handle(request)).status).toBe(403);
  const form = new FormData();
  form.append("operations", JSON.stringify(operation));
  form.append("map", JSON.stringify(map));
  form.append("0", new Blob(["csv"]), "real.csv");
  const res = await handle(
    new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "GraphQL-Require-Preflight": "true" },
      body: form,
    }),
  );
  expect(await res.json()).toEqual({ data: { save: "csv" } });
});

test("early native FormData rejections leave the caller alive", () => {
  // An encoder failure can surface *after* the response, outside of the
  // handler's promise. Let a separate process run through normal shutdown.
  const script = `
    const assert = require("node:assert/strict");
    const { GraphQLSchema, GraphQLObjectType, GraphQLString } = require("graphql");
    const { createGraphQLFetchHandler } = require("./src/graphql/fetch");
    const { GraphQLUpload } = require("./src/graphql/upload");
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          save: {
            type: GraphQLString,
            args: { file: { type: GraphQLUpload } },
            resolve() { throw new Error("denied"); },
          },
        },
      }),
    });
    const handle = createGraphQLFetchHandler({ schema, uploads: {} });
    async function run(preflight, quoted = false) {
      const form = new FormData();
      form.append("operations", JSON.stringify({
        query: "query($file: Upload!) { save(file: $file) }",
        variables: { file: null },
      }));
      form.append("map", JSON.stringify({ 0: ["variables.file"] }));
      form.append("0", new Blob(["data"]), "file.csv");
      const request = new Request("http://localhost/graphql", {
        method: "POST", body: form,
        headers: preflight ? { "GraphQL-Require-Preflight": "true" } : {},
      });
      if (quoted) {
        const type = request.headers.get("content-type");
        request.headers.set("content-type", type.replace(/boundary=(.*)/, 'boundary="$1"'));
      }
      const response = await handle(request);
      if (preflight) {
        assert.equal((await response.json()).errors[0].message, "denied");
      } else {
        assert.equal(response.status, 403);
        assert.equal(request.bodyUsed, false);
      }
    }
    Promise.all([run(false), run(true), run(true, true)]).then(() => console.log("returned"));
  `;
  const preload = process.versions.bun
    ? []
    : ["-r", "ts-node/register/transpile-only"];
  const child = spawnSync(process.execPath, [...preload, "-e", script], {
    cwd: resolve(__dirname, "../.."),
    encoding: "utf8",
    timeout: 10000,
  });
  expect({ status: child.status, stderr: child.stderr }).toMatchObject({
    status: 0,
    stderr: expect.not.stringContaining("ERR_INVALID_STATE"),
  });
  expect(child.stdout).toContain("returned");
});

async function withLoopbackServer(
  app: express.Express,
  run: (server: Server) => Promise<void>,
) {
  const server = app.listen(0, "127.0.0.1");
  if (!server.listening) {
    await once(server, "listening");
  }
  try {
    expect(server.address()).toMatchObject({ address: "127.0.0.1" });
    await run(server);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function expressApp(schema: GraphQLSchema) {
  const app = express();
  app.post("/graphql", graphqlUploadExpress({ schema }), async (req, res) => {
    res.json(
      await graphql({
        schema,
        source: req.body.query,
        variableValues: req.body.variables,
      }),
    );
  });
  return app;
}

test("Fetch and Express defer singleton list coercion to GraphQL", async () => {
  const list = new GraphQLNonNull(
    new GraphQLList(new GraphQLNonNull(GraphQLUpload)),
  );
  const group = new GraphQLInputObjectType({
    name: "Group",
    fields: { files: { type: list } },
  });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        read: {
          type: GraphQLString,
          args: { files: { type: list } },
          resolve: async (_, { files }) =>
            text((await files[0]).createReadStream()),
        },
        grouped: {
          type: GraphQLString,
          args: {
            groups: { type: new GraphQLList(new GraphQLNonNull(group)) },
          },
          resolve: async (_, { groups }) =>
            text((await groups[0].files[0]).createReadStream()),
        },
      },
    }),
  });
  const run = createGraphQLFetchHandler({ schema, uploads: {} });
  const app = expressApp(schema);
  await withLoopbackServer(app, async (server) => {
    const client = supertest(server);
    const query = "query($files: [Upload!]!) { read(files: $files) }";
    for (const [operation, path, key] of [
      [{ query, variables: { files: null } }, "variables.files", "read"],
      [{ query, variables: { files: [null] } }, "variables.files.0", "read"],
      [
        {
          query: "query($groups: [Group!]) { grouped(groups: $groups) }",
          variables: { groups: { files: null } },
        },
        "variables.groups.files",
        "grouped",
      ],
    ] as const) {
      const body =
        field("operations", operation) +
        field("map", { 0: [path] }) +
        file("0", "hello") +
        end;
      const expected = { data: { [key]: "hello" } };
      expect(await (await run(post(body))).json()).toEqual(expected);
      const result = await client
        .post("/graphql")
        .set(headers)
        .send(body)
        .expect(200);
      expect(result.body).toEqual(expected);
    }
  });
});

test("rejects forged Upload values", () => {
  expect(() =>
    GraphQLUpload.parseValue({ promise: Promise.resolve({}) }),
  ).toThrow("Upload value invalid");
  expect(() => GraphQLUpload.serialize({})).toThrow("serialization");
});

test("nested lists read in reverse order using Web and Node streams", async () => {
  const body =
    field("operations", {
      query: "mutation($input: FilesInput){ many(input:$input) }",
      variables: { input: { files: [null, null] } },
    }) +
    field("map", {
      a: ["variables.input.files.0"],
      b: ["variables.input.files.1"],
    }) +
    file("a", "é".repeat(90000)) +
    file("b", "") +
    end;
  // The resolver is waiting on file B, so a missing part must reject the
  // outstanding file promise as well as the stream for A.
  const missing = body.replace(file("b", ""), "");
  expect((await handle(post(missing))).status).toBe(400);
  const res = await handle(post(body));
  expect(await res.json()).toEqual({
    data: { many: "," + "é".repeat(90000) + "," + "é".repeat(90000) },
  });
});

test.each(["__proto__", "prototype", "constructor"])(
  "rejects the reserved upload key %s without a schema",
  (key) => {
    // Supply an own null placeholder so only the reserved-name guard rejects it.
    const body = {
      query: "mutation($input: FilesInput){many(input:$input)}",
      variables: { input: { [key]: null } },
    };
    const paths = { 0: [`variables.input.${key}`] };
    expect(() => mapUploads(body, paths, 1, () => ({}))).toThrow(
      "Invalid upload variable path",
    );
  },
);

test.each([
  ["batch", field("operations", [operation]) + field("map", map)],
  ["field order", field("map", map) + field("operations", operation)],
  ["bad JSON", prefix.replace(JSON.stringify(map), "{")],
  ["invalid map", field("operations", operation) + field("map", "wrong")],
  [
    "non-variable target",
    field("operations", operation) + field("map", { 0: ["extensions.file"] }),
  ],
  [
    "unsafe path",
    field("operations", {
      ...operation,
      variables: { file: { constructor: null } },
    }) + field("map", { 0: ["variables.file.constructor"] }),
  ],
  [
    "multiple paths",
    field("operations", operation) +
      field("map", { 0: ["variables.file", "variables.other"] }),
  ],
  [
    "duplicate path",
    field("operations", operation) +
      field("map", { 0: ["variables.file"], 1: ["variables.file"] }),
  ],
  [
    "missing path",
    field("operations", operation) + field("map", { 0: ["variables.missing"] }),
  ],
  [
    "non-null target",
    field("operations", { ...operation, variables: { file: "already" } }) +
      field("map", map),
  ],
  [
    "array supplied for a scalar",
    field("operations", { ...operation, variables: { file: [null] } }) +
      field("map", { 0: ["variables.file.0"] }),
  ],
  [
    "wrong schema type",
    field("operations", {
      query: "mutation($input: FilesInput){many(input:$input)}",
      variables: { input: { label: null } },
    }) + field("map", { 0: ["variables.input.label"] }),
  ],
  [
    "unreachable variable",
    field("operations", {
      ...operation,
      query: "mutation($file: Upload!){ __typename }",
    }) + field("map", map),
  ],
  [
    "variable reused",
    field("operations", {
      ...operation,
      query:
        "mutation($file: Upload!){ save(file:$file) other:save(file:$file) }",
    }) + field("map", map),
  ],
  [
    "fragment reuse",
    field("operations", {
      ...operation,
      query:
        "mutation($file: Upload!){...F ...F} fragment F on Mutation {save(file:$file)}",
    }) + field("map", map),
  ],
])("rejects %s before authentication", async (_, fields) => {
  let calls = 0;
  const run = createGraphQLFetchHandler({
    schema,
    uploads: {},
    authenticate() {
      calls++;
      return null;
    },
  });
  expect((await run(post(fields + file("0", "x") + end))).status).toBe(400);
  expect(calls).toBe(0);
});

test.each([
  ["missing", prefix + end],
  ["extra", prefix + file("0", "ok") + file("1", "extra") + end],
  ["duplicate", prefix + file("0", "ok") + file("0", "again") + end],
  ["truncated", prefix + file("0", "short")],
])("rejects %s files", async (_, body) => {
  expect((await handle(post(body))).status).toBe(400);
});

test("limits enforce bytes received, including without content-length", async () => {
  for (const uploads of [
    { maxFileSize: 4 },
    { maxFieldSize: 5 },
    { maxRequestSize: valid.length - 1 },
  ]) {
    const run = createGraphQLFetchHandler({ schema, uploads });
    expect((await run(post(valid))).status).toBe(413);
  }
  const two =
    field("operations", operation) +
    field("map", { ...map, 1: ["variables.b"] }) +
    end;
  expect(
    (
      await createGraphQLFetchHandler({ schema, uploads: { maxFiles: 1 } })(
        post(two),
      )
    ).status,
  ).toBe(413);
  const exact = createGraphQLFetchHandler({
    schema,
    uploads: { maxFileSize: 5, maxRequestSize: valid.length },
  });
  expect((await exact(post(valid))).status).toBe(200);
  const request = post(valid);
  request.headers.set("content-length", "50000000");
  expect((await handle(request)).status).toBe(413);
  expect(request.bodyUsed).toBe(false);
  expect(() =>
    createGraphQLFetchHandler({ schema, uploads: { maxFiles: Infinity } }),
  ).toThrow();
});

function liveBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    body,
    send(value: string) {
      controller.enqueue(Buffer.from(value));
    },
    end(value: string) {
      controller.enqueue(Buffer.from(value));
      controller.close();
    },
    cancelled: () => cancelled,
  };
}

test.each([
  "success",
  "extra file",
  "oversize",
  "disconnect",
])("concurrent consumption and late %s", async (mode) => {
  const wire = liveBody();
  const abort = new AbortController();
  let started!: () => void;
  const first = new Promise<void>((r) => {
    started = r;
  });
  let upload!: FileUpload;
  let committed = false;
  const data = "a".repeat(100000);
  const run = createGraphQLFetchHandler({
    uploads: mode === "oversize" ? { maxFileSize: data.length } : {},
    schema: buildSchema(async (f) => {
      upload = f;
      const chunks: Buffer[] = [];
      for await (const chunk of f.createReadStream()) {
        chunks.push(chunk);
        started();
      }
      committed = true;
      return Buffer.concat(chunks).toString();
    }),
  });
  const result = run(post(wire.body, abort.signal));
  wire.send(prefix + file("0", data).slice(0, -2));
  await first;
  expect(committed).toBe(false);
  if (mode === "disconnect") {
    abort.abort();
  } else {
    wire.end(
      "é\n\r\n" + (mode === "extra file" ? file("bad", "extra") : "") + end,
    );
  }
  const res = await result;
  if (mode === "success") {
    expect(await res.json()).toEqual({ data: { save: data + "é\n" } });
  } else {
    expect(res.status).toBe(mode === "oversize" ? 413 : 400);
    await expect(upload.completed).rejects.toThrow();
  }
  expect(committed).toBe(mode === "success");
  expect(() => upload.createReadStream()).toThrow("closed");
});

test("validation, auth and denied resolvers release unfinished uploads", async () => {
  for (const mode of ["validation", "auth", "resolver"]) {
    const wire = liveBody();
    let reader: Readable | undefined;
    const run = createGraphQLFetchHandler({
      uploads: {},
      authenticate() {
        if (mode === "auth") {
          throw new Error("auth failed");
        }
        return null;
      },
      schema: buildSchema(async (f) => {
        reader = f.createReadStream();
        throw new Error("denied");
      }),
    });
    const result = run(post(wire.body));
    wire.send(
      (mode === "validation" ? prefix.replace("save(", "unknown(") : prefix) +
        file("0", "x".repeat(100000)),
    );
    if (mode === "auth") {
      await expect(result).rejects.toThrow("auth failed");
    } else {
      const response = await result;
      expect(await response.json()).toHaveProperty("errors");
    }
    if (mode === "resolver") {
      expect(reader?.destroyed).toBe(true);
    }
    expect(wire.cancelled()).toBe(true);
  }
});

test.each([
  "next chunk",
  "end of request",
])("a rejected pipeline stops a reader waiting for the %s", async (waitingFor) => {
  const wire = liveBody();
  const run = createGraphQLFetchHandler({
    uploads: {},
    schema: buildSchema(async (file) => {
      await pipeline(
        file.createReadStream(),
        new Writable({
          write(_chunk, _encoding, callback) {
            callback(new Error("Invalid CSV columns"));
          },
        }),
      );
      return "saved";
    }),
  });
  const result = run(post(wire.body));
  // A small chunk lets the reader ask for more data before the sink fails.
  // Keep the wire open. Reporting a validation error must not need more bytes.
  wire.send(waitingFor === "next chunk" ? prefix + file("0", "name") : valid);
  const response = await result;
  expect(await response.json()).toMatchObject({
    errors: [{ message: "Invalid CSV columns" }],
  });
  expect(wire.cancelled()).toBe(true);
});

test("a delayed multipart epilogue still counts against the request limit", async () => {
  const wire = liveBody();
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let committed = false;
  const run = createGraphQLFetchHandler({
    uploads: { maxRequestSize: valid.length },
    schema: buildSchema(async (f) => {
      for await (const chunk of f.createReadStream()) {
        expect(chunk.toString()).toBe("hello");
        started();
      }
      committed = true;
      return "done";
    }),
  });
  const result = run(post(wire.body));
  wire.send(valid);
  await reading;
  await new Promise((resolve) => setImmediate(resolve));
  wire.end("epilogue");
  expect((await result).status).toBe(413);
  expect(committed).toBe(false);
});

test("Express preserves operation extensions while replacing file placeholders", async () => {
  const app = express();
  app.post("/graphql", graphqlUploadExpress({ schema }), async (req, res) => {
    const { query, variables, extensions } = req.body;
    const result = await graphql({
      schema,
      source: query,
      variableValues: variables,
    });
    res.json({ ...result, extensions });
  });
  const extensions = { trace: { id: "123" } };
  await withLoopbackServer(app, async (server) => {
    const client = supertest(server);
    const response = await client
      .post("/graphql")
      .set("GraphQL-Require-Preflight", "true")
      .field("operations", JSON.stringify({ ...operation, extensions }))
      .field("map", JSON.stringify(map))
      .attach("0", Buffer.from("hello"), "example.csv")
      .expect(200);
    expect(response.body).toEqual({ data: { save: "hello" }, extensions });
  });
});

test("Express reads the first chunk before the client sends the rest", async () => {
  const start = prefix + file("0", "x".repeat(100000)).slice(0, -2);
  const tail = "tail\r\n" + end;
  let sendTail!: () => void;
  const schema = buildSchema(
    async ({ filename, mimetype, createReadStream }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of createReadStream()) {
        if (!chunks.length) {
          sendTail();
        }
        chunks.push(chunk);
      }
      return [filename, mimetype, Buffer.concat(chunks).length].join(",");
    },
  );
  await withLoopbackServer(expressApp(schema), async (server) => {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing port");
    }
    const port = address.port;
    const result = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/graphql",
          agent: false,
          headers: {
            ...headers,
            "Content-Length": Buffer.byteLength(start + tail),
          },
        },
        (res) => text(res).then(resolve, reject),
      );
      req.on("error", reject);
      req.setTimeout(3000, () =>
        req.destroy(new Error("Resolver did not stream the upload")),
      );
      sendTail = () => req.end(tail);
      req.write(start);
    });
    expect(JSON.parse(result)).toEqual({
      data: { save: "example.csv,text/csv,100004" },
    });
  });
});

test("a short backing file cannot silently truncate a successful read", async () => {
  const file = new UploadFile(
    "example.csv",
    "text/csv",
    "7bit",
    Promise.resolve(),
  );
  try {
    await file.write(Readable.from([Buffer.from("one,two")]));
    await file["handle"]!.truncate(3);
    await expect(text(file.value.createReadStream())).rejects.toThrow(
      "before all written bytes",
    );
  } finally {
    file.stop();
    await file.close();
  }
});

test("Express gates only multipart POST requests and checks the header before dispatch", async () => {
  const app = express();
  app.use(express.json(), graphqlUploadExpress({ schema }));
  app.use((_req, res) => {
    res.sendStatus(204);
  });
  await withLoopbackServer(app, async (server) => {
    const client = supertest(server);
    await client.post("/").send({ query: "{ __typename }" }).expect(204);
    await client.put("/").set(headers).send(valid).expect(405);
    await client
      .post("/")
      .set("Content-Type", headers["Content-Type"])
      .send(valid)
      .expect(403);
    await client
      .post("/")
      .set(headers)
      .send(prefix + end)
      .expect(400);
  });
});
