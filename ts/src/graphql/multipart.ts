import { type GraphQLSchema } from "graphql";
import type { Readable } from "node:stream";
import { type FileUpload, UploadFile } from "./upload_file";
import { mapUploads, UploadError, type GraphQLOperation } from "./upload_map";

export interface UploadLimits {
  maxFiles?: number;
  maxFieldSize?: number;
  maxFileSize?: number;
  maxRequestSize?: number;
}

export function uploadLimits(options: UploadLimits) {
  const limits = {
    maxFiles: options.maxFiles ?? 10,
    maxFieldSize: options.maxFieldSize ?? 1_000_000,
    maxFileSize: options.maxFileSize ?? 10_000_000,
    maxRequestSize: options.maxRequestSize ?? 25_000_000,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(key + " must be a positive integer");
    }
  }
  return limits;
}

class Pending<T> {
  resolve!: (value: T) => void;
  reject!: (error: Error) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
  constructor() {
    // GraphQL validation or authorization may skip a resolver entirely.
    this.promise.catch(() => {});
  }
}

// Only a multipart parser can supply this token. Plain JSON cannot supply files.
export class Upload extends Pending<FileUpload> {}

export function startMultipart(
  getInput: () => Readable,
  contentType: string,
  contentLength: string | undefined,
  preflight: string | undefined,
  limits: Required<UploadLimits>,
  schema?: GraphQLSchema,
) {
  if (preflight !== "true") {
    throw new UploadError(
      "Multipart requests require GraphQL-Require-Preflight: true",
      403,
    );
  }
  if (Number(contentLength) > limits.maxRequestSize) {
    throw new UploadError("Request too large", 413);
  }
  const { Busboy } =
    require("@fastify/busboy") as typeof import("@fastify/busboy");
  let parser: ReturnType<typeof Busboy>;
  try {
    parser = new Busboy({
      headers: { "content-type": contentType },
      limits: {
        fields: 2,
        files: limits.maxFiles,
        parts: limits.maxFiles + 2,
        fieldSize: limits.maxFieldSize,
        fileSize: limits.maxFileSize,
      },
    });
  } catch {
    throw new UploadError("Invalid multipart content type");
  }

  // Validate all headers before taking ownership of the request stream.
  const input = getInput();
  const ready = new Pending<GraphQLOperation>();
  const complete = new Pending<void>();
  const pending = new Map<string, Upload>();
  const files: UploadFile[] = [];
  const sources: Readable[] = [];
  const writes: Promise<void>[] = [];
  let operations: string | undefined;
  let operation: GraphQLOperation | undefined;
  let failure: UploadError | undefined;
  let cleanup: Promise<void> | undefined;
  let finished = false;
  let bytes = 0;
  const received = new Pending<void>();

  function fail(error: UploadError) {
    if (failure || cleanup) {
      return;
    }
    failure = error;
    ready.reject(error);
    complete.reject(error);
    for (const upload of pending.values()) {
      upload.reject(error);
    }
    received.reject(error);
    input.off("data", count);
    input.unpipe(parser);
    parser.destroy();
    for (const source of sources) {
      source.destroy();
    }
    release();
  }

  function release() {
    // Stop readers immediately, including any waiting for the next write.
    for (const file of files) {
      file.stop(failure);
    }
    cleanup = Promise.allSettled(writes)
      .then(() => Promise.all(files.map((file) => file.close())))
      .then(() => {});
    cleanup.catch(() => {});
  }

  const invalid = () => fail(new UploadError("Invalid multipart request"));
  const tooLarge = () => fail(new UploadError("Multipart limit exceeded", 413));
  input.on("error", invalid);
  input.once("close", () => {
    if (!input.readableEnded) {
      invalid();
    }
  });
  function count(chunk: Buffer) {
    bytes += chunk.length;
    if (bytes > limits.maxRequestSize) {
      tooLarge();
    }
  }
  input.on("data", count);
  input.once("end", () => received.resolve());
  parser.on("error", invalid);
  parser.on("filesLimit", tooLarge);
  parser.on("fieldsLimit", invalid);
  parser.on("partsLimit", tooLarge);
  parser.on("field", (name, value, truncatedName, truncatedValue) => {
    if (failure) {
      return;
    }
    if (truncatedName || truncatedValue) {
      tooLarge();
      return;
    }
    if (name === "operations" && operations === undefined) {
      operations = value;
      return;
    }
    if (name !== "map" || operations === undefined || operation) {
      invalid();
      return;
    }
    try {
      operation = mapUploads(
        JSON.parse(operations),
        JSON.parse(value),
        limits.maxFiles,
        (key) => {
          const upload = new Upload();
          pending.set(key, upload);
          return upload;
        },
        schema,
      );
    } catch (error) {
      fail(
        error instanceof UploadError
          ? error
          : new UploadError("Invalid multipart operation or map"),
      );
    }
  });
  parser.on("file", (key, source, filename, encoding, mimetype) => {
    source.on("error", invalid);
    const slot = pending.get(key);
    if (failure || !operation || !slot || !filename) {
      source.resume();
      invalid();
      return;
    }
    pending.delete(key);
    source.once("limit", tooLarge);
    const file = new UploadFile(filename, mimetype, encoding, complete.promise);
    files.push(file);
    sources.push(source);
    const write = file.write(source);
    writes.push(write);
    write.catch(() => fail(new UploadError("Could not store upload", 500)));
    slot.resolve(file.value);
    // A map alone isn't an upload. Dispatch on the first file's headers,
    // before its contents arrive or any later file has to start.
    if (files.length === 1) {
      ready.resolve(operation);
    }
  });
  parser.once("finish", () => {
    if (!operation || pending.size > 0) {
      fail(new UploadError("Missing multipart field or file"));
      return;
    }
    // Busboy can finish at the final boundary before the HTTP body ends.
    // Keep counting bytes in any epilogue after the parser unpipes.
    if (!input.readableEnded) {
      process.nextTick(() => input.resume());
    }
    Promise.all([...writes, received.promise]).then(
      () => {
        finished = true;
        complete.resolve();
      },
      () => {},
    );
  });
  input.pipe(parser);

  return {
    input,
    operation: ready.promise,
    completed: complete.promise,
    get error() {
      return failure;
    },
    close() {
      if (!cleanup) {
        if (finished) {
          release();
        } else {
          fail(new UploadError("Upload closed"));
        }
      }
      return cleanup!;
    },
  };
}
