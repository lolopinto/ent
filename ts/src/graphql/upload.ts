import type { Readable } from "stream";
import { GraphQLScalarType } from "graphql";

import GraphQLUploadImport = require("graphql-upload/GraphQLUpload.js");
import graphqlUploadExpressImport = require("graphql-upload/graphqlUploadExpress.js");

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

const upload = GraphQLUploadImport as GraphQLScalarType;
export const GraphQLUpload = new GraphQLScalarType({
  ...upload.toConfig(),
  parseValue(value) {
    const pending = upload.parseValue(value) as Promise<FileUpload>;
    const guarded = pending.then((file) => {
      // Preserve non-enumerable upload metadata and the original stream options.
      const result: FileUpload = Object.create(
        Object.getPrototypeOf(file),
        Object.getOwnPropertyDescriptors(file),
      );
      result.createReadStream = (...args) =>
        guardUploadReader(file.createReadStream(...args));
      return result;
    });
    // Like graphql-upload, handle rejections even if the resolver skips this file.
    guarded.catch(() => {});
    return guarded;
  },
});

export const graphqlUploadExpress = graphqlUploadExpressImport as (
  options?: GraphQLUploadExpressOptions,
) => any;
