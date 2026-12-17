import type { Environment } from "./cli.ts";

const maxBytes = 8 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Each direction uses an unsigned big-endian request ID and body size.
// Only one request can be in flight, so excess bytes cannot be another reply.
async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  id: number,
) {
  const header = Buffer.alloc(8);
  let body: Buffer | undefined;
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error("Truncated frame");
    let chunk = value;
    if (!body) {
      const take = Math.min(chunk.length, header.length - offset);
      header.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset < header.length) continue;
      const length = header.readUInt32BE(4);
      if (header.readUInt32BE() !== id || length > maxBytes)
        throw new Error("Invalid header");
      body = Buffer.alloc(length);
      offset = 0;
      chunk = chunk.subarray(take);
    }
    if (chunk.length > body.length - offset) throw new Error("Excess data");
    body.set(chunk, offset);
    offset += chunk.length;
    if (offset === body.length) return decoder.decode(body);
  }
}

export function startWorker(
  options: Environment,
  command: string[],
  timeout = 5000,
) {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    child = Bun.spawn(command, {
      ...options,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    throw new Error("Worker startup failed");
  }
  const reader = child.stdout.getReader();
  let sequence = 0;
  let busy = false;
  let closed = false;
  let failure: Error | undefined;

  async function exchange<T>(action: () => Promise<T>) {
    if (closed) throw new Error("Worker closed");
    if (busy) throw new Error("Worker busy");
    busy = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error("Worker timeout"));
      }, timeout);
    });
    try {
      return await Promise.race([action(), deadline]);
    } catch {
      closed = true;
      child.kill("SIGKILL");
      await child.exited;
      failure = new Error(expired ? "Worker timeout" : "Worker failed");
      throw failure;
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }

  return {
    redact(input: string) {
      return exchange(async () => {
        const size = Buffer.byteLength(input);
        if (size > maxBytes) throw new Error("Request too large");
        const frame = Buffer.alloc(8 + size);
        frame.writeUInt32BE(++sequence);
        frame.writeUInt32BE(size, 4);
        frame.write(input, 8);
        const write = async () => {
          for (let offset = 0; offset < frame.length;) {
            const written = await child.stdin.write(frame.subarray(offset));
            if (written <= 0) throw new Error("Short write");
            offset += written;
          }
          await child.stdin.flush();
        };
        const [, text] = await Promise.all([
          write(),
          readFrame(reader, sequence),
        ]);
        return text;
      });
    },
    close() {
      // Preserve the original error when a caller closes in a finally block.
      if (failure) return Promise.reject<number>(failure);
      return exchange(async () => {
        closed = true;
        await child.stdin.end();
        if (!(await reader.read()).done || (await child.exited) !== 0)
          throw new Error("Unclean exit");
        const peak = child.resourceUsage()?.maxRSS;
        if (!peak || !Number.isFinite(peak) || peak < 0)
          throw new Error("Missing RSS");
        return peak;
      });
    },
  };
}
