import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticMarkers } from "../screening-corpus.ts";
import { startWorker } from "./worker.ts";

function fake(cwd: string, script: string, timeout?: number) {
  return startWorker(
    { cwd, env: { HOME: cwd, TMPDIR: cwd } },
    [process.execPath, "-e", script],
    timeout,
  );
}

const echo = `for await(const chunk of Bun.stdin.stream()) await Bun.write(Bun.stdout,chunk)`;

async function rejects(request: Promise<unknown>, message: string) {
  const matched = await request.then(
    () => false,
    (error: unknown) => error instanceof Error && error.message === message,
  );
  expect(matched).toBe(true);
}

test("serial frames preserve arbitrary text, including split large messages", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "frames-"));
  const worker = fake(root.path, echo);
  const first = worker.redact("");
  await rejects(worker.redact("overlap"), "Worker busy");
  expect(await first).toBe("");
  for (const input of ["\ufeffcafé\n\0", "x".repeat(1024 ** 2 + 1), "last"])
    expect((await worker.redact(input)) === input).toBe(true);
  expect(await worker.close()).toBeGreaterThan(0);
});

test("crashes, stale responses and malformed frames invalidate the worker", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "failed-frames-"));
  for (const bytes of [
    [],
    [0, 0, 0, 1],
    [0, 0, 0, 2, 0, 0, 0, 0],
    [0, 0, 0, 1, 0, 0, 0, 2, 65],
    [0, 0, 0, 1, 0, 0, 0, 1, 255],
    [0, 0, 0, 1, 1, 0, 0, 0],
  ]) {
    const worker = fake(
      root.path,
      `await Bun.stdin.stream().getReader().read();await Bun.write(Bun.stdout,Buffer.from([${bytes.join(",")}]));process.exit(1)`,
    );
    await rejects(worker.redact(syntheticMarkers[0]), "Worker failed");
    await rejects(worker.redact("new"), "Worker closed");
  }
});

test("timeout discards the pending request and only a fresh worker can continue", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "restart-"));
  const worker = fake(root.path, "await Bun.sleep(30000)", 100);
  await rejects(worker.redact(syntheticMarkers[0]), "Worker timeout");
  await rejects(worker.redact("new"), "Worker closed");
  const fresh = fake(root.path, echo);
  expect((await fresh.redact("new")) === "new").toBe(true);
  await fresh.close();
});
