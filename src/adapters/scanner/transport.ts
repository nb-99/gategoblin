import { isAbsolute } from "node:path";
import { MAX_REQUEST_FIELDS } from "../../protection/screen.ts";
import type { ByteSpan, Findings } from "./findings.ts";

export const MAX_INPUT_BYTES = 8 * 1024 * 1024;
export const MAX_SPANS = 65_536;
const REQUEST_HEADER = 8;
const RESPONSE_HEADER = 12;
const SPAN_BYTES = 8;
const greeting = Buffer.from("gategoblin/2 betterleaks/2.0.3 re2 lazy\n");
const BATCH_FLAG = 0x80000000;
// In a field length (not the frame length), this bit skips only the
// standalone scan. The field is always part of the complete joined scan.
const REUSE_STANDALONE = 0x80000000;
const REJECTED_BATCH = 0x80000000;
type Reply = Findings &
  (
    | { batch?: never }
    | { batch: "verified" }
    | { batch: "rejected"; prefix: number }
  );

export interface HelperTransport {
  scan(
    input: string | readonly string[],
    reuse?: ReadonlySet<string>,
  ): Promise<Reply>;
  close(): Promise<void>;
  exited: Promise<void>;
}

interface ActiveScan {
  readonly id: number;
  readonly encodedLength: number;
  readonly payload: Uint8Array;
  readonly header: Buffer;
  headerOffset: number;
  body: Buffer | undefined;
  bodyOffset: number;
  spanCount: number;
  resolve: (spans: readonly ByteSpan[] | number) => void;
  reject: (error: Error) => void;
}

function encodeRequest(
  id: number,
  input: string | readonly string[],
  reuse?: ReadonlySet<string>,
) {
  const batch = typeof input !== "string";
  const fields = batch ? input : [input];
  if (batch && (fields.length < 2 || fields.length > MAX_REQUEST_FIELDS))
    throw new Error("Invalid field count");
  let byteLength = fields.length - 1;
  for (const field of fields) {
    if (field.length > MAX_INPUT_BYTES - byteLength)
      throw new Error("Input exceeds maximum size");
    byteLength += Buffer.byteLength(field);
    if (byteLength > MAX_INPUT_BYTES)
      throw new Error("Input exceeds maximum size");
    if (!field.isWellFormed()) throw new Error("Invalid UTF-16 input");
  }
  const offset = REQUEST_HEADER + (batch ? 4 + 4 * fields.length : 0);
  const frame = Buffer.allocUnsafe(offset + byteLength);
  const encodedLength = byteLength + (batch ? BATCH_FLAG : 0);
  frame.writeUInt32BE(id, 0);
  frame.writeUInt32BE(encodedLength, 4);
  if (batch) frame.writeUInt32BE(fields.length, REQUEST_HEADER);
  // Write separators directly into the frame to avoid a second joined string.
  let cursor = offset;
  for (const [i, field] of fields.entries()) {
    if (i) frame[cursor++] = 10;
    const written = frame.write(field, cursor, "utf8");
    if (batch)
      frame.writeUInt32BE(
        written + (reuse?.has(field) ? REUSE_STANDALONE : 0),
        REQUEST_HEADER + 4 + 4 * i,
      );
    cursor += written;
  }
  if (cursor !== frame.length) throw new Error("Invalid UTF-16 input");
  return { frame, payload: frame.subarray(offset), encodedLength };
}

function isUtf8Boundary(payload: Uint8Array, offset: number): boolean {
  if (offset === payload.byteLength) return true;
  const byte = payload[offset];
  return byte !== undefined && (byte & 0xc0) !== 0x80;
}

function parseSpans(
  body: Buffer,
  spanCount: number,
  payload: Uint8Array,
): readonly ByteSpan[] | undefined {
  const spans: ByteSpan[] = [];
  let prevEnd = 0;
  for (let i = 0; i < spanCount; i++) {
    const start = body.readUInt32BE(i * SPAN_BYTES);
    const end = body.readUInt32BE(i * SPAN_BYTES + 4);
    if (
      start < prevEnd ||
      start >= end ||
      end > payload.byteLength ||
      !isUtf8Boundary(payload, start) ||
      !isUtf8Boundary(payload, end)
    ) {
      return undefined;
    }
    prevEnd = end;
    spans.push([start, end] as const);
  }
  return spans;
}

async function writeFrame(sink: Bun.FileSink, frame: Uint8Array) {
  try {
    for (let offset = 0; offset < frame.byteLength;) {
      const written = await sink.write(frame.subarray(offset));
      if (written <= 0) throw new Error("Helper write failed");
      offset += written;
    }
    await sink.flush();
  } catch {
    throw new Error("Helper write failed");
  }
}

export function startHelper(binary: string): HelperTransport {
  if (binary.length === 0 || !isAbsolute(binary) || binary.includes("\0")) {
    throw new Error("Invalid helper binary path");
  }

  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    child = Bun.spawn([binary], {
      cwd: "/",
      env: {},
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    throw new Error("Helper startup failed");
  }

  const reader = child.stdout.getReader();
  const exited: Promise<void> = child.exited.then(
    () => undefined,
    () => undefined,
  );
  let sequence = 0;
  let busy = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let active: ActiveScan | undefined;

  function failActive(error: Error) {
    const current = active;
    if (!current) return;
    active = undefined;
    current.reject(error);
  }

  function terminate(reason?: Error): Promise<void> {
    closed = true;
    if (reason) failActive(reason);
    closing ??= (async () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await reader.cancel().catch(() => undefined);
      await exited;
      try {
        await child.stdin.end();
      } catch {
        // Pipe already closed.
      }
    })();
    return closing;
  }

  function consume(current: ActiveScan, chunk: Uint8Array): Error | undefined {
    if (!current.body) {
      const take = Math.min(
        chunk.length,
        RESPONSE_HEADER - current.headerOffset,
      );
      current.header.set(chunk.subarray(0, take), current.headerOffset);
      current.headerOffset += take;
      if (current.headerOffset < RESPONSE_HEADER) return undefined;
      const id = current.header.readUInt32BE(0);
      const length = current.header.readUInt32BE(4);
      const count = current.header.readUInt32BE(8);
      chunk = chunk.subarray(take);
      if (id !== current.id || length !== current.encodedLength) {
        return new Error("Invalid response header");
      }
      if (length >= BATCH_FLAG && count >= REJECTED_BATCH) {
        if (chunk.length) return new Error("Excess response data");
        active = undefined;
        current.resolve(count - REJECTED_BATCH);
        return;
      }
      if (count > MAX_SPANS) return new Error("Invalid response header");
      current.spanCount = count;
      current.body = Buffer.allocUnsafe(count * SPAN_BYTES);
    }
    if (chunk.length > current.body.length - current.bodyOffset) {
      return new Error("Excess response data");
    }
    if (chunk.length > 0) {
      current.body.set(chunk, current.bodyOffset);
      current.bodyOffset += chunk.length;
    }
    if (current.bodyOffset < current.body.length) return undefined;
    const spans = parseSpans(current.body, current.spanCount, current.payload);
    if (!spans) return new Error("Invalid response spans");
    active = undefined;
    current.resolve(spans);
    return undefined;
  }

  void (async () => {
    try {
      let matched = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (!closed)
            void terminate(
              new Error(active ? "Truncated response" : "Helper exited"),
            );
          else failActive(new Error("Helper closed"));
          return;
        }
        if (value.byteLength === 0 || closed) continue;
        let chunk = value;
        if (matched < greeting.length) {
          const count = Math.min(chunk.length, greeting.length - matched);
          if (
            !greeting
              .subarray(matched, matched + count)
              .equals(chunk.subarray(0, count))
          ) {
            void terminate(new Error("Incompatible helper"));
            return;
          }
          matched += count;
          if (chunk.length === count) continue;
          chunk = chunk.subarray(count);
        }
        const error = active
          ? consume(active, chunk)
          : new Error("Unexpected helper output");
        if (error) {
          void terminate(error);
          return;
        }
      }
    } catch {
      if (!closed) void terminate(new Error("Helper read failed"));
      else failActive(new Error("Helper closed"));
    }
  })();

  void exited.then(() => {
    if (!closed) void terminate(new Error("Helper exited"));
  });

  return {
    async scan(input, reuse) {
      if (closed) throw new Error("Helper closed");
      if (busy) throw new Error("Helper busy");
      const nextId = (sequence + 1) >>> 0 || 1;
      const { frame, payload, encodedLength } = encodeRequest(
        nextId,
        input,
        reuse,
      );
      sequence = nextId;
      busy = true;
      const response = new Promise<readonly ByteSpan[] | number>(
        (resolve, reject) => {
          active = {
            id: nextId,
            encodedLength,
            payload,
            header: Buffer.allocUnsafe(RESPONSE_HEADER),
            headerOffset: 0,
            body: undefined,
            bodyOffset: 0,
            spanCount: 0,
            resolve,
            reject,
          };
        },
      );
      try {
        const [, spans] = await Promise.all([
          writeFrame(child.stdin, frame),
          response,
        ]);
        // Extra output can retire the helper after parsing but before flush.
        if (closed) throw new Error("Helper closed");
        if (typeof spans === "number") {
          if (spans > input.length) throw new Error("Invalid response header");
          return {
            bytes: payload,
            spans: [],
            batch: "rejected",
            prefix: spans,
          };
        }
        return {
          bytes: payload,
          spans,
          ...(typeof input !== "string" && { batch: "verified" as const }),
        };
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error("Helper failed");
        await terminate(failure);
        throw failure;
      } finally {
        busy = false;
      }
    },
    close: () => terminate(new Error("Helper closed")),
    exited,
  };
}
