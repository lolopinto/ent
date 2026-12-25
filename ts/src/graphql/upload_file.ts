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
  private wake?: () => void;
  private changed?: Promise<void>;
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
    this.finished = true;
    this.notify();
  }

  private notify() {
    this.wake?.();
    this.changed = undefined;
    this.wake = undefined;
  }

  private async *read() {
    let offset = 0;
    while (!this.closed) {
      if (offset === this.length) {
        if (this.finished) {
          // Do not report clean EOF until the final boundary, every mapped file
          // and the aggregate byte limit have all been checked.
          await this.completed;
          return;
        }
        this.changed ??= new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        await this.changed;
        continue;
      }
      // Never read past a completed write. A zero-byte read here is a failed
      // transfer, not end-of-file, even if the last write finished meanwhile.
      const size = Math.min(this.length - offset, 64 * 1024);
      const { bytesRead, buffer } = await this.handle!.read(
        Buffer.allocUnsafe(size),
        0,
        size,
        offset,
      );
      if (!bytesRead) {
        throw new Error("Upload ended before all written bytes were read");
      }
      offset += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    throw new Error("Upload closed");
  }

  private createReadStream(): Readable {
    if (this.closed) {
      throw new Error("Upload closed");
    }
    const reader = Readable.from(this.read(), { objectMode: false });
    this.readers.add(reader);
    reader.once("close", () => this.readers.delete(reader));
    // A resolver can abandon an opened stream without attaching a listener.
    reader.on("error", () => {});
    return reader;
  }

  stop(error?: Error) {
    this.closed = true;
    this.notify();
    for (const reader of this.readers) {
      reader.destroy(error);
    }
  }

  async close() {
    await this.handle?.close();
  }
}
