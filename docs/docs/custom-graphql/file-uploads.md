---
sidebar_position: 5
---

# File uploads

Ent supports streaming GraphQL multipart POST requests on Node and Bun. A resolver
can process the first bytes while the client is still uploading the file.

## Enable uploads

Fetch accepts JSON by default. Pass `uploads: {}` to enable multipart requests
with the defaults shown here.

```ts
import { createGraphQLFetchHandler } from "@snowtop/ent/graphql";

const handle = createGraphQLFetchHandler({
  schema,
  authenticate,
  uploads: {
    maxFiles: 10,
    maxFileSize: 10_000_000,
    maxFieldSize: 1_000_000,
    maxRequestSize: 25_000_000,
  },
});
```

For Express, install the middleware before your GraphQL handler. Pass the schema
so Ent can check that each mapped path targets an `Upload` input. The same
four limits are available here.

```ts
import { graphqlUploadExpress } from "@snowtop/ent/graphql/upload";

app.post("/graphql", graphqlUploadExpress({ schema }), graphqlHandler);
```

Sizes are in bytes. `maxFieldSize` applies separately to the operation and the
map. `maxRequestSize` includes all files, fields and multipart framing, even
without a `Content-Length` header. Each limit must be a positive safe integer.
Set limits appropriate for the available temporary disk space and the number
of concurrent requests. Configure request timeouts on the server or proxy.

### Custom Node HTTP/1.1 adapters

If you wrap `createGraphQLFetchHandler` in a `node:http` server, check the
incoming request after the handler returns and before sending response headers.
An early rejection can leave unread upload bytes on the connection. Disable
keep-alive for incomplete requests so a retry uses a fresh connection.

```ts
if (!req.complete) {
  res.shouldKeepAlive = false;
}
```

Express middleware and `Bun.serve` need no additional handling.

## Send a file

Ent requires `GraphQL-Require-Preflight: true` on every multipart request,
including same-origin uploads. The [GraphQL over HTTP draft](https://http-spec.graphql.org/draft/#sec-Exercise-caution)
uses this custom header as an example of how to prevent cross-site request
forgery (CSRF).

For cross-origin uploads, the header makes the browser check the server's CORS
policy before sending the file. Allow this header only for trusted origins.
Authenticate the request and check the caller's permissions in the resolver.

```ts
const form = new FormData();
form.append("operations", JSON.stringify({
  query: "mutation Import($file: Upload!) { importGuests(file: $file) }",
  variables: { file: null },
}));
form.append("map", JSON.stringify({ "0": ["variables.file"] }));
form.append("0", file);

await fetch("/graphql", {
  method: "POST",
  headers: { "GraphQL-Require-Preflight": "true" },
  body: form,
});
```

Send one operation followed by its map and then the files. Each file must
replace one existing `null` placeholder. Nested objects and lists work, for
example `variables.input.files.0`. Each variable containing uploads can appear
only once in the selected operation, including through fragments. Use a
different file part and path for each entry in a list.

## gqlFileUpload

Declare the argument with `gqlFileUpload` from `@snowtop/ent/graphql`. Codegen
uses the `Upload` scalar and passes the resolver a `Promise<FileUpload>`.
For example, this mutation returns the number of records in a CSV file.

```ts
import { gqlFileUpload, gqlMutation } from "@snowtop/ent/graphql";
import { GraphQLInt } from "graphql";
import type { FileUpload } from "@snowtop/ent/graphql/upload";

export class GuestResolver {
  @gqlMutation({
    class: "GuestResolver",
    type: GraphQLInt,
    args: [{ name: "file", type: gqlFileUpload }],
    async: true,
  })
  async importGuests(file: Promise<FileUpload>) {
    return countGuests(file);
  }
}
```

Use a streaming parser so you can check rows as they arrive.

```ts
import type { FileUpload } from "@snowtop/ent/graphql/upload";
import { parse } from "csv-parse";
import { pipeline } from "node:stream/promises";

async function countGuests(file: Promise<FileUpload>) {
  const { createReadStream } = await file;
  let count = 0;
  await pipeline(createReadStream(), parse({ columns: true }), async (rows) => {
    for await (const row of rows) {
      if (!row.name) {
        throw new Error("Missing guest name");
      }
      count++;
    }
  });
  return count;
}
```

The file promise resolves when its part starts. Each call to
`createReadStream()` or `stream()` opens an independent Node or Web reader from
the beginning. Ent writes incoming bytes to a private temporary file, so
resolvers can read files in any order. Finish reading before returning from
the resolver. Ent closes readers and releases temporary storage when the
request ends or fails.

**Wait for a successful end of stream before committing changes.** Ent delays
the clean end of each stream until it has received and validated the entire
multipart body. A late size violation, missing part or disconnect can still
fail a stream after the resolver has received data. If you only inspect a
prefix or metadata, await `upload.completed` on the resolved file before
saving. Ent cannot roll back application writes made earlier.

Treat `filename`, `mimetype` and `encoding` as untrusted metadata. Generate
storage names on the server and validate the actual contents and any limits
specific to your file format.

## Migrating from graphql-upload

Remove the `graphql-upload` dependency. Import `GraphQLUpload`,
`graphqlUploadExpress` and the `FileUpload` type from
`@snowtop/ent/graphql/upload`. Handwritten fields and generated fields must
use the same scalar. Existing `gqlFileUpload` declarations still work.

Update clients to send the preflight header. Split batched requests and
deduplicated uploads into separate operations or file parts. The old custom
`processRequest` hook and private `capacitor` object are no longer available.
