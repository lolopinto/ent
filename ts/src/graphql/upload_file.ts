import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

export interface FileUpload {
  filename: string;
  mimetype: string;
  encoding: string;
  /** Resolves after the whole request has passed multipart validation. */
  completed: Promise<void>;
  createReadStream(): Readable;
  stream(): ReadableStream<Uint8Array>;
}

// A resolver can wait for file B before consuming A, or read A twice.
// Spool independently of the readers, with backpressure from disk to the client.
export class UploadFile {
  readonly value: FileUpload;
  private handle?: FileHandle;
  private length = 0;
  private readers = new Set<Readable>();
  private waiting = new Set<() => void>();
  private closed = false;
  private finished = false;

  constructor(
    filename: string,
    mimetype: string,
    encoding: string,
    private readonly completed: Promise<void>,
  ) {
    // Preserve destructuring of createReadStream, and keep storage private.
    this.value = {
      filename,
      mimetype,
      encoding,
      completed,
      createReadStream: () => this.createReadStream(),
      stream: () =>
        Readable.toWeb(this.createReadStream(), {
          strategy: { highWaterMark: 1 },
        }) as unknown as ReadableStream<Uint8Array>,
    };
  }

  async write(source: Readable) {
    const path = join(tmpdir(), "ent-upload-" + randomUUID());
    this.handle = await open(path, "wx+", 0o600);
    // Keep only the open descriptor. Even an interrupted process leaves no file.
    await unlink(path);
    for await (const chunk of source) {
      await this.handle.writeFile(chunk);
      this.length += chunk.length;
      this.notify();
    }
    // The request can only complete once every write has returned. Notify
    // readers of EOF separately so a failed pipeline can close immediately.
    this.completed.then(
      () => {
        this.finished = true;
        this.notify();
      },
      (error) => this.stop(error),
    );
  }

  private notify() {
    for (const read of this.waiting) {
      read();
    }
    this.waiting.clear();
  }

  private createReadStream(): Readable {
    if (this.closed) {
      throw new Error("Upload closed");
    }
    let offset = 0;
    // Readable.from waits for a pending iterator.next() before closing. A
    // pipeline rejecting a CSV row must be able to stop without another write.
    const read = () => {
      if (reader.destroyed) {
        return;
      }
      if (offset === this.length) {
        if (this.finished) {
          reader.push(null);
        } else {
          this.waiting.add(read);
        }
        return;
      }
      // Never read past a completed write. A zero-byte read here indicates
      // truncation even if the last write finished meanwhile.
      const size = Math.min(this.length - offset, 64 * 1024);
      this.handle!.read(Buffer.allocUnsafe(size), 0, size, offset).then(
        ({ bytesRead, buffer }) => {
          if (reader.destroyed) {
            return;
          }
          if (!bytesRead) {
            reader.destroy(
              new Error("Upload ended before all written bytes were read"),
            );
            return;
          }
          offset += bytesRead;
          reader.push(buffer.subarray(0, bytesRead));
        },
        (error) => reader.destroy(error),
      );
    };
    const reader = new Readable({ read });
    this.readers.add(reader);
    reader.once("close", () => {
      this.waiting.delete(read);
      this.readers.delete(reader);
    });
    // A resolver can abandon an opened stream without attaching a listener.
    reader.on("error", () => {});
    return reader;
  }

  stop(error?: Error) {
    this.closed = true;
    this.waiting.clear();
    for (const reader of this.readers) {
      reader.destroy(error);
    }
  }

  async close() {
    await this.handle?.close();
  }
}
