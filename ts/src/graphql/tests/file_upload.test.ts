import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLString,
  GraphQLNonNull,
  GraphQLBoolean,
  GraphQLList,
} from "graphql";
import { GraphQLUpload, graphqlUploadExpress } from "../upload";
import { expectMutation } from "../../testutils/ent-graphql-tests";

const fileContents = ["col1,col2", "data1,data2"].join("\n");
const tempFiles: string[] = [];

function createTempFile() {
  // Generate a unique file name
  const tempDir = os.tmpdir();
  const tempFilePath = path.join(
    tempDir,
    `tempfile-${crypto.randomUUID()}.txt`,
  );

  // Write content to the newly created file
  fs.writeFileSync(tempFilePath, fileContents, "utf8");
  tempFiles.push(tempFilePath);

  return tempFilePath;
}

async function readStream(file): Promise<string> {
  const stream = file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else {
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

afterEach(() => {
  while (tempFiles.length > 0) {
    const tempFilePath = tempFiles.pop()!;
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
  }
});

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
              // Hand-written and generated fields must share one Upload type.
              new GraphQLList(new GraphQLNonNull(GraphQLUpload)),
            ),
          },
        },
        async resolve(src, args) {
          // Ent resolves each promise as buffering starts, so consume
          // multiple uploads concurrently instead of serializing the reads.
          await Promise.all(
            args.files.map(async (f) => {
              const file = await f;
              const data = await readStream(file);
              if (data !== fileContents) {
                throw new Error(`invalid file sent`);
              }
            }),
          );

          return true;
        },
      },
    },
  }),
});

test("file upload", async () => {
  const file = createTempFile();

  await expectMutation(
    {
      schema: schema,
      mutation: "fileUpload",
      args: {
        file,
      },
      disableInputWrapping: true,
      customHandlers: [
        graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
      ],
    },
    [".", true],
  );
});

test("file upload. with stream", async () => {
  const file = createTempFile();

  await expectMutation(
    {
      schema: schema,
      mutation: "fileUpload",
      args: {
        file: fs.createReadStream(file),
      },
      disableInputWrapping: true,
      customHandlers: [
        graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
      ],
    },
    [".", true],
  );
});

test("file upload. with buffer", async () => {
  const file = createTempFile();

  await expectMutation(
    {
      schema: schema,
      mutation: "fileUpload",
      args: {
        file: fs.readFileSync(file),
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

test("file upload. no graphqlUploadExpress", async () => {
  const file = createTempFile();

  await expectMutation(
    {
      schema: schema,
      mutation: "fileUpload",
      args: {
        file,
      },
      disableInputWrapping: true,
      // Let the client finish sending the body before GraphQL rejects the
      // unparsed request. Otherwise Bun can report EPIPE instead of the 400.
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

test("file upload multiple", async () => {
  const file = createTempFile();
  const file2 = createTempFile();

  await expectMutation(
    {
      schema: schema,
      mutation: "fileUploadMultiple",
      args: {
        files: [file, file2],
      },
      disableInputWrapping: true,
      customHandlers: [
        graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }),
      ],
    },
    [".", true],
  );
});
