import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { text } from "node:stream/consumers";
import Upload = require("graphql-upload/Upload.js");
import { WriteStream } from "fs-capacitor";
import { GraphQLUpload, graphqlUploadExpress, type FileUpload } from "./upload";

async function processUpload(upload: InstanceType<typeof Upload>) {
  const request = Object.assign(new EventEmitter(), { is: () => true });
  const middleware = graphqlUploadExpress({
    processRequest: async () => [
      { variables: {} },
      { variables: { input: { files: [upload, upload] } } },
    ],
  });
  await new Promise<void>((resolve, reject) => {
    middleware(request, {}, (err) => (err ? reject(err) : resolve()));
  });
}

async function startUpload() {
  const upload = new Upload();
  await processUpload(upload);
  const writer = new WriteStream();
  upload.resolve({
    filename: "test.csv",
    mimetype: "text/csv",
    encoding: "7bit",
    capacitor: writer,
    createReadStream: (options) => writer.createReadStream(options),
  });
  return {
    writer,
    file: GraphQLUpload.parseValue(upload) as Promise<FileUpload>,
  };
}

test.each([
  "",
  "first,é\n",
])("a read racing the final upload write keeps all bytes after %j", async (prefix) => {
  const { writer, file } = await startUpload();
  const suffix = "last,row";
  const read = fs.read;
  try {
    await once(writer, "ready");
    if (prefix) {
      writer.write(prefix);
      await once(writer, "write");
    }
    const upload = await file;
    const stream = upload.createReadStream();
    // Hold the first real EOF until the writer has committed the last
    // chunk. This deterministically reproduces the Linux callback order.
    const spy = jest.spyOn(fs, "read").mockImplementation(((
      fd,
      buffer,
      offset,
      length,
      position,
      callback,
    ) => {
      read(fd, buffer, offset, length, position, (err, bytes, data) => {
        if (err || bytes || fd !== writer._fd || writer.writableEnded) {
          callback(err, bytes, data);
          return;
        }
        writer.once("finish", () => callback(err, bytes, data));
        writer.end(suffix);
      });
    }) as typeof fs.read);
    try {
      expect(await text(stream)).toBe(prefix + suffix);
    } finally {
      spy.mockRestore();
    }
    expect(await text(upload.createReadStream())).toBe(prefix + suffix);
  } finally {
    writer.release();
  }
});

test("a custom request processor can supply frozen upload metadata", async () => {
  const writer = new WriteStream();
  const upload = new Upload();
  const file = Object.freeze({
    filename: "frozen.csv",
    mimetype: "text/csv",
    encoding: "7bit",
    createReadStream: () => writer.createReadStream(),
  });
  try {
    upload.resolve(file);
    await processUpload(upload);
    const guarded = (await GraphQLUpload.parseValue(upload)) as FileUpload;
    expect(Object.isFrozen(guarded)).toBe(true);
    expect(guarded.filename).toBe(file.filename);
    writer.end("first,row");
    await once(writer, "finish");
    expect(await text(guarded.createReadStream())).toBe("first,row");
    fs.ftruncateSync(writer._fd, 0);
    await expect(text(guarded.createReadStream())).rejects.toThrow(
      "Upload ended before all written bytes were read",
    );
  } finally {
    writer.release();
  }
});

test("empty uploads reach EOF normally", async () => {
  const { writer, file } = await startUpload();
  try {
    writer.end();
    expect(await text((await file).createReadStream())).toBe("");
  } finally {
    writer.release();
  }
});

test("a genuinely short backing file fails instead of retrying forever", async () => {
  const { writer, file } = await startUpload();
  try {
    writer.end("missing");
    await once(writer, "finish");
    fs.ftruncateSync(writer._fd, 0);
    await expect(text((await file).createReadStream())).rejects.toThrow(
      "Upload ended before all written bytes were read",
    );
  } finally {
    writer.release();
  }
});

test("the scalar preserves upload validation and transfer errors", async () => {
  expect(() => GraphQLUpload.parseValue({})).toThrow("Upload value invalid");
  const upload = new Upload();
  await processUpload(upload);
  const file = GraphQLUpload.parseValue(upload);
  const error = new Error("upload cancelled");
  upload.reject(error);
  await expect(file).rejects.toBe(error);
});
