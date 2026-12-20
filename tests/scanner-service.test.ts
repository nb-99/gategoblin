import { expect, test } from "bun:test";
import type { Findings } from "../src/adapters/scanner/findings.ts";
import { createScanner } from "../src/adapters/scanner/service.ts";
import {
  MAX_INPUT_BYTES,
  MAX_SPANS,
  type HelperTransport,
} from "../src/adapters/scanner/transport.ts";
import type { ScanTiming } from "../src/diagnostics.ts";
import { syntheticMarkers } from "./screening-corpus.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function findings(input: string, spans: Findings["spans"] = []): Findings {
  return { bytes: Buffer.from(input), spans };
}

function rig(
  starts: ("missing" | "miss" | "false-positive" | "throw" | "ok")[] = [],
  notify: (message: string) => void = () => {},
) {
  let ms = 0;
  const timers = new Map<() => void, number>();
  const events: ScanTiming[] = [];
  const calls: {
    input: string;
    reply: ReturnType<typeof Promise.withResolvers<Findings>>;
  }[] = [];
  const launches: number[] = [];
  const exits: (() => void)[] = [];
  const scanner = createScanner({
    binary: "/test",
    notify,
    diagnostics: { record: (event) => events.push(event) },
    clock: {
      now: () => ms,
      after(delay, callback) {
        timers.set(callback, ms + delay);
        return () => timers.delete(callback);
      },
    },
    launch(): HelperTransport {
      launches.push(ms);
      const mode = starts.shift();
      if (mode === "missing") throw new Error(syntheticMarkers[0]);
      const exit = Promise.withResolvers<void>();
      exits.push(exit.resolve);
      let count = 0;
      return {
        scan(input) {
          if (typeof input !== "string") input = input.join("\n");
          if (++count === 1)
            return Promise.resolve(
              findings(input, mode === "miss" ? [] : [[8, input.length - 1]]),
            );
          if (count === 2)
            return Promise.resolve(
              findings(input, mode === "false-positive" ? [[0, 4]] : []),
            );
          if (mode === "throw") throw new Error(input);
          const reply = Promise.withResolvers<Findings>();
          calls.push({ input, reply });
          return reply.promise;
        },
        exited: exit.promise,
        close() {
          exit.resolve();
          return exit.promise;
        },
      };
    },
  });
  return {
    scanner,
    calls,
    launches,
    events,
    exits,
    timers,
    scan: (input: string, options?: Parameters<typeof scanner.screen>[2]) =>
      scanner.screen("content", [input], options),
    async advance(delta: number) {
      await settle();
      const end = ms + delta;
      while (timers.size) {
        const [fire, at] = [...timers].sort((a, b) => a[1] - b[1])[0]!;
        if (at > end) break;
        timers.delete(fire);
        ms = at;
        fire();
        await settle();
      }
      ms = end;
    },
    async complete(delta: number) {
      ms += delta;
      const call = calls.at(-1)!;
      call.reply.resolve(findings(call.input));
      await settle();
    },
    [Symbol.asyncDispose]: () => scanner.close(),
  };
}

test("a thrown scan and rejected retry return no input or error details", async () => {
  for (const use of ["content", "action"] as const) {
    await using r = rig(["throw", "ok"]);
    await r.advance(0);
    const pending = r.scanner.screen(use, ["prefix", syntheticMarkers[0]]);
    await r.advance(100);
    const retry = r.calls.at(-1)!;
    retry.reply.reject(new Error(retry.input));
    expect(await pending).toEqual({ kind: "failed" });
  }
});

test("the joined scan must retain every standalone finding before releasing repeats", async () => {
  await using r = rig();
  await r.advance(0);
  const fields = ["token = SAMPLE", "SAMPLE"];
  async function batch(combined: Findings["spans"]) {
    const result = r.scanner.screenFields(fields);
    for (const spans of [[[8, 14]], [], combined] as const) {
      const call = r.calls.at(-1)!;
      call.reply.resolve(findings(call.input, spans));
      await settle();
    }
    return result;
  }
  expect(await batch([])).toEqual({ kind: "failed" });
  expect(await batch([[7, 14]])).toEqual({ kind: "failed" });
  expect(
    await batch([
      [8, 14],
      [14, 15],
    ]),
  ).toEqual({ kind: "failed" });
  expect(
    await batch([
      [0, 8],
      [8, 14],
      [15, 21],
    ]),
  ).toEqual({
    kind: "redacted",
    fields: ["[REDACTED][REDACTED]", "[REDACTED]"],
  });
});

test("ordered scans preserve the instruction unless their repeat edits conflict", async () => {
  await using r = rig();
  await r.advance(0);
  const fields = ["Check A B C", "\x1b[mB C", "B C"];
  const a = [6, 7] as const;
  const b = [8, 9] as const;
  const c = [10, 11] as const;
  async function prompt(raw: Findings["spans"], plain: Findings["spans"]) {
    const pending = r.scanner.screenFields(fields, { alternatePositions: [1] });
    for (const spans of [[a], [], [], raw, plain]) {
      const call = r.calls.at(-1)!;
      call.reply.resolve(findings(call.input, spans));
      await settle();
    }
    const result = await pending;
    return result.kind === "failed" ? undefined : result.fields[0];
  }
  const both = "Check [REDACTED] [REDACTED] C";
  expect(await prompt([a, b], [a])).toBe(both);
  expect(await prompt([a, b], [a, b])).toBe(both);
  expect(await prompt([a, b], [a, c])).toBe("[REDACTED]");
  expect(await prompt([a], [])).toBeUndefined();
});

test("standalone findings share one limit across the batch", async () => {
  await using r = rig();
  await r.advance(0);
  const result = r.scanner.screenFields(["x".repeat(MAX_SPANS), "y"]);
  const spans = Array.from(
    { length: MAX_SPANS },
    (_, i) => [i, i + 1] as const,
  );
  for (const ranges of [spans, [[0, 1]]] as const) {
    const call = r.calls.at(-1)!;
    call.reply.resolve(findings(call.input, ranges));
    await settle();
  }
  expect(r.calls).toHaveLength(2);
  expect(await result).toEqual({ kind: "failed" });
});

test("invalid later fields and oversized batches never start a scan", async () => {
  await using r = rig();
  await r.advance(0);
  for (const fields of [
    ["prompt", "valid", "\ud800"],
    ["é", "a".repeat(MAX_INPUT_BYTES - 2)],
    Array<string>(1025).fill("x"),
  ]) {
    const pending = r.scanner.screenFields(fields);
    expect(r.calls).toHaveLength(0);
    expect((await pending).kind).toBe("failed");
  }
  expect(
    r.events.map((event) => [event.attempts, event.fieldsScanned]),
  ).toEqual([
    [0, 0],
    [0, 0],
    [0, 0],
  ]);
  expect(r.events.at(-1)?.outcome).toBe("field-limit");
});

test("interrupted model batches report no unconfirmed fields and preserve waiting callers", async () => {
  await using r = rig();
  const batch = r.scanner.screenRequestFields(["context", "prompt", "wire"]);
  const next = r.scan("next");
  await r.advance(0);
  for (let i = 0; i < 2; i++) {
    expect(r.calls.at(-1)!.input).toBe("context\nprompt\nwire");
    r.calls.at(-1)!.reply.reject(new Error("Incomplete reply"));
    await r.advance(100);
  }
  expect((await batch).kind).toBe("failed");
  await r.complete(1);
  expect(await next).toEqual({ kind: "clean", text: "next" });
  expect(r.events).toMatchObject([
    { attempts: 2, fieldsScanned: 0 },
    { attempts: 1, fieldsScanned: 1 },
  ]);
});

test("a batch holds one FIFO turn and retries every field together", async () => {
  await using r = rig();
  const fields = ["prompt", "body"];
  const batch = r.scanner.screenFields(fields);
  fields[1] = "changed";
  const next = r.scan("next");
  await r.advance(0);
  await r.complete(10);
  r.calls.at(-1)!.reply.reject(new Error("lost"));
  await r.advance(100);
  for (const expected of ["prompt", "body", "prompt\nbody", "next"]) {
    expect(r.calls.at(-1)!.input).toBe(expected);
    await r.complete(10);
  }
  expect(await batch).toEqual({ kind: "clean", fields: ["prompt", "body"] });
  expect((await next).kind).toBe("clean");
  expect(r.events.map((e) => e.attempts)).toEqual([2, 1]);
  expect(r.events.map((e) => e.fieldsScanned)).toEqual([2, 1]);
  expect(r.events[1]!.largestBlockerMs).toBe(40);
});

test("a cancelled batch cannot continue on a replacement helper", async () => {
  await using r = rig();
  const abort = new AbortController();
  const batch = r.scanner.screenFields(["a", "b", "c"], {
    signal: abort.signal,
  });
  const next = r.scan("next");
  await r.advance(0);
  await r.complete(1);
  const interrupted = r.calls.at(-1)!;
  abort.abort();
  await r.advance(0);
  interrupted.reply.resolve(findings(interrupted.input));
  await r.complete(1);
  expect(await batch).toEqual({ kind: "failed" });
  expect((await next).kind).toBe("clean");
  expect(r.calls.map((c) => c.input)).toEqual(["a", "b", "next"]);
  expect(r.events.map((e) => e.outcome)).toEqual(["cancelled", "clean"]);
  expect(r.events.map((e) => e.fieldsScanned)).toEqual([1, 1]);
});

test("an interrupted retry retains completed fields without counting skipped empty slots", async () => {
  await using r = rig();
  const pending = r.scanner.screenArguments(["first", "", "second", "third"]);
  await r.advance(0);
  await r.complete(1);
  await r.complete(1);
  r.calls.at(-1)!.reply.reject(new Error("lost"));
  await r.advance(100);
  r.calls.at(-1)!.reply.reject(new Error("lost"));
  expect((await pending).kind).toBe("failed");
  expect(r.calls.map((c) => c.input)).toEqual([
    "first",
    "second",
    "third",
    "first",
  ]);
  expect(r.events[0]).toMatchObject({ attempts: 2, fieldsScanned: 2 });
});

test("notices explain blocked deliveries even when the display throws", async () => {
  const notices: string[] = [];
  const marker = syntheticMarkers[0];
  await using r = rig([], (message) => {
    notices.push(message);
    throw new Error(marker);
  });
  await r.advance(0);
  const action = r.scanner.screen("action", [marker]);
  r.calls
    .at(-1)!
    .reply.resolve(findings(marker, [[0, Buffer.byteLength(marker)]]));
  expect(await action).toEqual({ kind: "withheld" });
  const pending = r.scan(marker);
  const queued = r.scan(marker, { timeoutMs: 5 });
  await r.advance(5);
  expect(await queued).toEqual({ kind: "failed" });
  r.calls.at(-1)!.reply.reject(new Error(marker));
  await r.advance(100);
  r.calls.at(-1)!.reply.reject(new Error(marker));
  expect(await pending).toEqual({ kind: "failed" });
  const recovering = r.scan(marker, { timeoutMs: 10 });
  await r.advance(10);
  expect(await recovering).toEqual({ kind: "failed" });
  expect(await r.scan(marker.padEnd(MAX_INPUT_BYTES + 1))).toEqual({
    kind: "failed",
  });
  await settle();
  expect(notices).toHaveLength(5);
  expect(notices[0]).toContain("submit the action again");
  expect(notices[1]).toContain("deadline");
  expect(notices[2]).toContain("could not verify");
  expect(notices[3]).toContain("helper installation");
  expect(notices[4]).toContain("scan limit");
  expect(notices.join("").includes(marker)).toBeFalse();
});

test("clean, redacted, cancelled and closed requests stay quiet", async () => {
  const notices: string[] = [];
  await using r = rig([], (message) => notices.push(message));
  const clean = r.scan("hello");
  await r.advance(0);
  await r.complete(1);
  expect((await clean).kind).toBe("clean");
  const marker = syntheticMarkers[0];
  const marked = r.scan(marker);
  r.calls
    .at(-1)!
    .reply.resolve(findings(marker, [[0, Buffer.byteLength(marker)]]));
  expect((await marked).kind).toBe("redacted");
  await r.scan(marker, { signal: AbortSignal.abort() });
  await r.scanner.close();
  await r.scan(marker);
  await settle();
  expect(r.events.map((t) => t.outcome)).toEqual([
    "clean",
    "redacted",
    "cancelled",
    "closed",
  ]);
  expect(notices).toEqual([]);
});

for (const blockers of [1, 10]) {
  test(`100 ms queue wait behind ${blockers} earlier request(s)`, async () => {
    await using r = rig();
    const before = Array.from({ length: blockers }, () => r.scan("first"));
    await r.advance(40);
    const short = r.scan("short");
    for (let i = 0; i < blockers; i++) await r.complete(100 / blockers);
    await r.complete(2);
    expect(
      (await Promise.all([...before, short])).every((x) => x.kind === "clean"),
    ).toBe(true);
    expect(r.events.at(-1)).toEqual({
      outcome: "clean",
      attempts: 1,
      fieldsScanned: 1,
      queueMs: 100,
      largestBlockerMs: 100 / blockers,
      scanMs: 2,
      recoveryMs: 0,
    });
  });
}

test("one blocker spans both attempts, excluding recovery and time before arrival", async () => {
  await using r = rig();
  const first = r.scan("first");
  await r.advance(20);
  const second = r.scan("second");
  await r.advance(10);
  r.exits[0]!();
  await r.advance(50);
  const third = r.scan("third");
  r.calls[0]!.reply.resolve(findings("late"));
  await r.advance(50);
  await r.complete(30);
  await r.complete(2);
  await r.complete(1);
  await Promise.all([first, second, third]);
  expect(r.calls.map((c) => c.input)).toEqual([
    "first",
    "first",
    "second",
    "third",
  ]);
  expect(r.events).toEqual([
    {
      outcome: "clean",
      attempts: 2,
      fieldsScanned: 1,
      queueMs: 0,
      largestBlockerMs: 0,
      scanMs: 60,
      recoveryMs: 100,
    },
    {
      outcome: "clean",
      attempts: 1,
      fieldsScanned: 1,
      queueMs: 40,
      largestBlockerMs: 40,
      scanMs: 2,
      recoveryMs: 100,
    },
    {
      outcome: "clean",
      attempts: 1,
      fieldsScanned: 1,
      queueMs: 32,
      largestBlockerMs: 30,
      scanMs: 1,
      recoveryMs: 50,
    },
  ]);
});

test("readiness requires both probes and a restored helper never replays failed content", async () => {
  await using r = rig(["miss", "missing", "false-positive"]);
  expect(await r.scan(syntheticMarkers[0])).toEqual({ kind: "failed" });
  await r.advance(100);
  expect(await r.scan("during outage")).toEqual({ kind: "failed" });
  await r.advance(600);
  const fresh = r.scan("fresh");
  await r.complete(1);
  expect((await fresh).kind).toBe("clean");
  expect(r.launches).toEqual([0, 100, 300, 700]);
  expect(r.calls.map((c) => c.input === "fresh")).toEqual([true]);
  expect(r.events.map((e) => e.attempts)).toEqual([0, 0, 1]);
});

test("timeout permits a single retry, even with unavailable replacements", async () => {
  await using r = rig(["ok", "missing", "miss"]);
  const first = r.scan("first");
  const second = r.scan("second");
  await r.advance(5700);
  r.calls[1]!.reply.reject(new Error(syntheticMarkers[0]));
  expect(await first).toEqual({ kind: "failed" });
  await r.advance(100);
  r.calls[0]!.reply.resolve(findings("late"));
  await r.complete(1);
  expect((await second).kind).toBe("clean");
  expect(r.calls.map((c) => c.input)).toEqual(["first", "first", "second"]);
  expect(r.events.map((e) => [e.outcome, e.attempts, e.recoveryMs])).toEqual([
    ["failed", 2, 700],
    ["clean", 1, 800],
  ]);
});

test("expiry and cancellation end queued, recovering and active requests exactly once", async () => {
  await using r = rig();
  const abort = new AbortController();
  const active = r.scan("active", { timeoutMs: 120 });
  const waiting = r.scan("waiting", { signal: abort.signal });
  const expired = r.scan("queued", { timeoutMs: 25 });
  await r.advance(15);
  abort.abort();
  await r.advance(15);
  r.exits[0]!();
  await r.advance(100);
  const next = r.scan("next", { timeoutMs: 10 });
  await r.complete(11); // The reply runs before the overdue timer callback.
  r.calls[0]!.reply.resolve(findings("late"));
  expect(
    (await Promise.all([active, waiting, expired, next])).map((x) => x.kind),
  ).toEqual(["failed", "failed", "failed", "failed"]);
  expect(
    r.events.map((e) => [
      e.outcome,
      e.attempts,
      e.largestBlockerMs,
      e.recoveryMs,
    ]),
  ).toEqual([
    ["cancelled", 0, 15, 0],
    ["expired", 0, 25, 0],
    ["expired", 1, 0, 90],
    ["expired", 1, 0, 0],
  ]);
  expect(r.calls.map((c) => c.input)).toEqual(["active", "next"]);
});

test("an active abort retires the helper, but preserves waiting callers", async () => {
  await using r = rig();
  const abort = new AbortController();
  const active = r.scan("active", { signal: abort.signal });
  const waiting = r.scan("waiting");
  await r.advance(30);
  abort.abort();
  expect(await active).toEqual({ kind: "failed" });
  await r.advance(0);
  expect(r.launches).toEqual([0, 30]);
  r.calls[0]!.reply.resolve(findings("late"));
  await r.complete(2);
  expect((await waiting).kind).toBe("clean");
  expect(r.calls.map((c) => c.input)).toEqual(["active", "waiting"]);
  expect(
    r.events.map((t) => [
      t.outcome,
      t.attempts,
      t.largestBlockerMs,
      t.recoveryMs,
    ]),
  ).toEqual([
    ["cancelled", 1, 0, 0],
    ["clean", 1, 30, 0],
  ]);
});

test("a retry shares the original deadline and cannot deliver a late success", async () => {
  await using r = rig();
  const pending = r.scan("timed", { timeoutMs: 5110 });
  await r.advance(5110);
  expect(await pending).toEqual({ kind: "failed" });
  for (const call of r.calls) call.reply.resolve(findings("late"));
  await r.advance(100);
  expect(r.events).toEqual([
    {
      outcome: "expired",
      attempts: 2,
      fieldsScanned: 0,
      queueMs: 0,
      scanMs: 5010,
      recoveryMs: 100,
      largestBlockerMs: 0,
    },
  ]);
});

test("overload checks the count and UTF-8 budgets before joining, including split pairs", async () => {
  await using r = rig();
  const noJoin = Object.assign(["!"], {
    join() {
      throw new Error("joined rejected input");
    },
  });
  const full = ["a".repeat(8 * 1024 * 1024 - 4), "\ud83d", "", "\udd11"];
  const abort = new AbortController();
  const batch = Array.from({ length: 4 }, () =>
    r.scanner.screen("content", full, { signal: abort.signal }),
  );
  expect(await r.scanner.screen("content", noJoin)).toEqual({ kind: "failed" });
  abort.abort();
  await Promise.all(batch);
  expect(r.events.filter((t) => t.outcome === "cancelled")).toHaveLength(4);
  expect(await r.scan("\ud800")).toEqual({ kind: "failed" });
  const pending = Array.from({ length: 32 }, () => r.scan("ok"));
  expect(await r.scanner.screen("content", noJoin)).toEqual({ kind: "failed" });
  await r.scanner.close();
  await Promise.all(pending);
  await r.advance(10000);
  expect(r.events.filter((t) => t.outcome === "closed")).toHaveLength(32);
  expect(r.events.filter((t) => t.outcome === "overloaded")).toHaveLength(2);
  expect(r.timers.size).toBe(0);
});
