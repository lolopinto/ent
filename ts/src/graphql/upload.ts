import type { Readable } from "stream";
import type { GraphQLScalarType } from "graphql";

import GraphQLUploadImport = require("graphql-upload/GraphQLUpload.js");
import graphqlUploadExpressImport = require("graphql-upload/graphqlUploadExpress.js");
import defaultProcessRequest = require("graphql-upload/processRequest.js");
import Upload = require("graphql-upload/Upload.js");

export interface FileUpload {
  filename: string;
  mimetype: string;
  encoding: string;
  createReadStream(): Readable;
}

export interface GraphQLUploadExpressOptions {
  maxFieldSize?: number;
  maxFileSize?: number;
  maxFiles?: number;
  [key: string]: unknown;
}

// graphql-upload 15 pins fs-capacitor 6. An empty read can complete after
// the last write and be mistaken for EOF. As in fs-capacitor 8, compare
// byte positions before ending the stream. Keep the fix local to this reader.
interface CapacitorReader extends Readable {
  _pos: number;
  _writeStream: { _pos: number };
}

function guardUploadReader(stream: Readable): Readable {
  const reader = stream as CapacitorReader;
  if (
    typeof reader._pos !== "number" ||
    typeof reader._writeStream?._pos !== "number"
  ) {
    return stream;
  }
  const push = reader.push;
  let retryPosition = -1;
  reader.push = function (chunk, encoding) {
    if (
      chunk === null &&
      !reader.destroyed &&
      reader._pos < reader._writeStream._pos
    ) {
      // The writer has finished. A second empty read at the same position
      // indicates a short file, so fail instead of looping or losing bytes.
      if (reader._pos === retryPosition) {
        reader.destroy(
          new Error("Upload ended before all written bytes were read"),
        );
      } else {
        retryPosition = reader._pos;
        reader._read(reader.readableHighWaterMark);
      }
      return false;
    }
    return push.call(reader, chunk, encoding);
  };
  return reader;
}

// Generated and hand-written fields must use the same scalar instance.
export const GraphQLUpload = GraphQLUploadImport as GraphQLScalarType;

function guardFile(file: FileUpload): FileUpload {
  // Custom processors may freeze the file. Install the guard before defining
  // any read-only properties on the copy, including non-enumerable metadata.
  const descriptors = Object.getOwnPropertyDescriptors(file);
  const method = descriptors.createReadStream;
  descriptors.createReadStream = {
    value: (...args) => guardUploadReader(file.createReadStream(...args)),
    configurable: method?.configurable ?? true,
    enumerable: method?.enumerable ?? true,
    writable: method === undefined || method.writable,
  };
  const result: FileUpload = Object.create(
    Object.getPrototypeOf(file),
    descriptors,
  );
  return Object.isExtensible(file) ? result : Object.preventExtensions(result);
}

type Operation = { variables?: unknown };

function guardUploads(operations: Operation | Operation[]) {
  const batch = Array.isArray(operations) ? operations : [operations];
  // A multipart map can reference one upload at several nested variable paths.
  // Visit each object once, without waiting for any files to arrive.
  const pending = new Set(batch.map((operation) => operation?.variables));
  for (const value of pending) {
    if (value instanceof Upload) {
      const upload = value as { promise: Promise<FileUpload> };
      upload.promise = upload.promise.then(guardFile);
      // Like graphql-upload, handle rejections even for unused files.
      upload.promise.catch(() => {});
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) {
        if (child && typeof child === "object") {
          pending.add(child);
        }
      }
    }
  }
}

export function graphqlUploadExpress(
  options: GraphQLUploadExpressOptions = {},
) {
  const { processRequest = defaultProcessRequest, ...limits } = options;
  return graphqlUploadExpressImport({
    ...limits,
    async processRequest(request, response, requestOptions) {
      const operations = await processRequest(
        request,
        response,
        requestOptions,
      );
      guardUploads(operations);
      return operations;
    },
  });
}
