import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { createSqliteHistoryStore } from "../src/adapters/diagnostics/sqlite-history.ts";
import { registerRequestScreening } from "../src/adapters/opencode/requests.ts";
import { screenPrompt } from "../src/adapters/opencode/server.ts";
import { jsonSnapshot } from "../src/adapters/opencode/tool-json.ts";
import {
  registerToolScreening,
  screenBlocks,
} from "../src/adapters/opencode/tools.ts";
import {
  renderFields,
  type ByteSpan,
} from "../src/adapters/scanner/findings.ts";
import { createScanner } from "../src/adapters/scanner/service.ts";
import { startHelper } from "../src/adapters/scanner/transport.ts";
import {
  createDebugSession,
  createDiagnostics,
  type ScanTiming,
} from "../src/diagnostics.ts";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "./screening-corpus.ts";
import { executable } from "./scanners/cli.ts";
import { patterns } from "./scanners/patterns.ts";

const binary = executable("GATEGOBLIN_TEST_SCANNER");
const [fixture, other, multiline] = syntheticMarkers;

function requestHooks(
  options: Pick<Parameters<typeof createScanner>[0], "launch" | "trust"> = {},
) {
  type Session = Parameters<typeof registerRequestScreening>[0];
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const session = {
    hook(name: string, fn: (event: unknown) => Promise<void>) {
      hooks.set(name, fn);
    },
  };
  const scanner = createScanner({
    binary,
    diagnostics: createDiagnostics(),
    ...options,
  });
  return { scanner, hooks, session: session as Session };
}

test("request hooks preserve clean bytes and withhold lossy or unverifiable payloads", async () => {
  const { scanner, hooks, session } = requestHooks();
  try {
    await registerRequestScreening(session, scanner);
    const send = hooks.get("experimental.ws.send")!;
    const http = hooks.get("http.request")!;
    const original = JSON.stringify({
      type: "response.create",
      input: "café 🗝\r\ncontrol",
      temperature: 0.25,
    });
    const clean = { frame: original };
    await send(clean);
    expect(clean.frame).toBe(original);
    const marked = {
      frame: JSON.stringify({
        input: `context\n${multiline}\nend`,
        metadata: { note: fixture },
      }),
    };
    await send(marked);
    expect(
      marked.frame ===
        JSON.stringify({
          input: "context\n[REDACTED]\nend",
          metadata: { note: "[REDACTED]" },
        }),
    ).toBeTrue();
    const contextual = createHash("sha256")
      .update("example-16")
      .digest("base64url")
      .slice(0, 24);
    const split = (text: string) => ({
      role: "assistant",
      content: [
        { type: "text", text: text.slice(0, 12) },
        { type: "text", text: text.slice(12) },
      ],
    });
    // Removing the assignment makes a second scan blind to the split repeat.
    const repeat = {
      frame: JSON.stringify({
        messages: [
          split(contextual),
          { role: "user", content: `token = "${contextual}"` },
        ],
      }),
    };
    await send(repeat);
    expect(
      repeat.frame ===
        JSON.stringify({
          messages: [
            {
              role: "assistant",
              content: [
                { type: "text", text: "[REDACTED]" },
                { type: "text", text: "[REDACTED]" },
              ],
            },
            { role: "user", content: 'token = "[REDACTED]"' },
          ],
        }),
    ).toBeTrue();
    for (const frame of [
      `{"input":"${fixture}","input":"clean"}`,
      `{"input":"${fixture}","n":9007199254740993}`,
      JSON.stringify({ [fixture]: "key" }),
      JSON.stringify({ model: fixture, input: "prompt" }),
      `{"input":"${fixture}`,
    ]) {
      const failure = await send({ frame }).catch((error: unknown) => error);
      expect(
        failure instanceof Error && !failure.message.includes(fixture),
      ).toBeTrue();
    }
    for (const [type, body] of [
      ["application/octet-stream", original],
      ["application/json", new Uint8Array([0xc0, 0x80])],
      ["application/json", `{"input":"${fixture}`],
    ] as const) {
      const event: { request: Request; response?: Response } = {
        request: new Request("http://127.0.0.1/", {
          method: "POST",
          headers: { "content-type": type },
          body,
        }),
      };
      await http(event);
      expect(event.response?.status).toBe(403);
      expect((await event.response!.text()).includes(fixture)).toBeFalse();
    }
  } finally {
    await scanner.close();
  }
});

test("verification reuses empty checks once, then retries and replays with full checks", async () => {
  const reused: boolean[] = [];
  const { scanner, hooks, session } = requestHooks({
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(input, reuse) {
          if (typeof input !== "string") {
            reused.push(input.some((field) => reuse?.has(field)));
            if (reused.length === 2)
              throw new Error("Verification interrupted");
          }
          return helper.scan(input, reuse);
        },
      };
    },
  });
  try {
    await registerRequestScreening(session, scanner);
    const send = hooks.get("experimental.ws.send")!;
    const body = (text: string) =>
      JSON.stringify({
        input: [
          { role: "user", content: "Read café.txt" },
          { role: "assistant", content: text },
        ],
      });
    for (let i = 0; i < 2; i++) {
      const event = { frame: body(fixture) };
      await send(event);
      expect(event.frame === body("[REDACTED]")).toBeTrue();
    }
    expect(reused).toEqual([false, true, false, false, true]);
  } finally {
    await scanner.close();
  }
});

test("verification checks current trust and joined repeats even for unchanged fields", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  const token = createHash("sha256")
    .update("example-16")
    .digest("base64url")
    .slice(0, 24);
  const diagnostics = createDiagnostics();
  const scanner = createScanner({
    binary,
    diagnostics,
    trust: { repository: "A", verified },
  });
  try {
    const first = await scanner.screenRequestFields([token, fixture, other]);
    if (first.kind !== "redacted" || !first.proof)
      throw new Error("Missing verification proof");
    const verification = scanner.screenRequestFields(
      [token, fixture, `token = "${token}"`],
      { verify: first.proof },
    );
    verified.clear();
    const result = await verification;
    expect(
      result.kind !== "failed" &&
        isDeepStrictEqual(result.fields, [
          "[REDACTED]",
          "[REDACTED]",
          'token = "[REDACTED]"',
        ]),
    ).toBeTrue();
    expect(diagnostics.snapshot().map((t) => t.fieldsScanned)).toEqual([3, 2]);
  } finally {
    await scanner.close();
  }
});

test("a fixture revoked during verification cannot reach the provider", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  let revoke = false;
  const { scanner, hooks, session } = requestHooks({
    trust: { repository: "A", verified },
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(input, reuse) {
          const reply = await helper.scan(input, reuse);
          if (
            revoke &&
            typeof input !== "string" &&
            input.includes("[REDACTED]")
          )
            verified.clear();
          return reply;
        },
      };
    },
  });
  try {
    await registerRequestScreening(session, scanner);
    const send = hooks.get("experimental.ws.send")!;
    const frame = JSON.stringify({ input: fixture, metadata: { note: other } });
    const allowed = { frame };
    await send(allowed);
    expect(allowed.frame === frame.replace(other, "[REDACTED]")).toBeTrue();
    revoke = true;
    const refused = await send({ frame }).catch((error: unknown) => error);
    expect(verified.size).toBe(0);
    expect(
      refused instanceof Error &&
        refused.message.startsWith("GateGoblin could not verify"),
    ).toBeTrue();
  } finally {
    await scanner.close();
  }
});

test("request hooks submit supplied and decoded content without alternate layouts", async () => {
  const { session, scanner, hooks } = requestHooks();
  const batches: string[][] = [];
  try {
    await registerRequestScreening(session, {
      ...scanner,
      screenRequestFields(fields, options) {
        batches.push([...fields].sort());
        return scanner.screenRequestFields(fields, options);
      },
    });
    const document = String.raw`{"\u0074oken"   : ["\ndemo",42]}`;
    const path = String.raw`C:\test\new\report.txt`;
    const partial = String.raw`{"note":"\u0061`;
    const output = JSON.stringify({ nested: document, path, partial });
    const wire = JSON.stringify({
      messages: [
        { role: "tool", content: output },
        { role: "assistant", content: [{ text: "a" }, { text: "b" }] },
      ],
    });
    const expected = [
      wire,
      "messages",
      "role",
      "tool",
      "content",
      output,
      "nested",
      document,
      "path",
      path,
      "partial",
      partial,
      "token",
      "\ndemo",
      "42",
      "assistant",
      "text",
      "a",
      "b",
      "ab",
    ].sort();
    const http: { request: Request; response?: Response } = {
      request: new Request("http://127.0.0.1/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: wire,
      }),
    };
    await hooks.get("http.request")!(http);
    expect(http.response).toBeUndefined();
    expect(await http.request.text()).toBe(wire);
    const ws = { frame: wire };
    await hooks.get("experimental.ws.send")!(ws);
    expect(ws.frame).toBe(wire);
    expect(batches).toEqual([expected, expected]);
  } finally {
    await scanner.close();
  }
});

test("request hooks reject unsupported HTTP bodies and enforce byte and value budgets before scanning", async () => {
  const { session, scanner, hooks } = requestHooks();
  try {
    let scans = 0;
    await registerRequestScreening(session, {
      ...scanner,
      screenRequestFields(fields, options) {
        scans++;
        return scanner.screenRequestFields(fields, options);
      },
    });
    const http = hooks.get("http.request")!;
    const send = hooks.get("experimental.ws.send")!;
    const url = "http://127.0.0.1/v1/responses";
    const headers = { "content-type": "application/json" };
    async function refused(init: RequestInit) {
      const request = new Request(url, { method: "POST", headers, ...init });
      const event: { request: Request; response?: Response } = { request };
      await http(event);
      expect(event.response?.status).toBe(403);
      expect(event.request === request).toBeTrue();
    }
    await refused({});
    await refused({ body: "" });
    await refused({ method: "PUT", body: "{}" });
    await refused({
      headers: { ...headers, "content-encoding": "gzip" },
      body: "{}",
    });
    const limit = 8 * 1024 * 1024;
    const rawLimit = 32 * 1024 * 1024;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(rawLimit));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    await refused({
      body: stream,
      headers: { ...headers, "content-length": "2" },
    });
    expect(cancelled).toBeTrue();
    // The nested document fits on the wire, but decoding both layers
    // consumes more than the shared byte budget.
    const inner = JSON.stringify({ note: "x".repeat(limit / 2) });
    const nested = JSON.stringify({
      input: JSON.stringify({ arguments: inner }),
    });
    expect(Buffer.byteLength(nested)).toBeLessThan(limit);
    // Count the request, message list, tool message, its three strings and
    // the decoded result array before counting its entries.
    const result = (entries: number) =>
      JSON.stringify({
        messages: [
          {
            role: "tool",
            tool_call_id: "read",
            content: JSON.stringify(Array<string>(entries).fill("ok")),
          },
        ],
      });
    for (const frame of [
      nested,
      result(65_537 - 7),
      JSON.stringify({ input: Array<number>(65_535).fill(0) }),
      JSON.stringify({ input: "é".repeat(limit / 2) }),
    ]) {
      await refused({ body: frame });
      const event = { frame };
      const failure: unknown = await send(event).catch(
        (error: unknown) => error,
      );
      expect(
        failure instanceof Error &&
          failure.message.startsWith("GateGoblin could not verify"),
      ).toBeTrue();
      expect(event.frame === frame).toBeTrue();
    }
    expect(scans).toBe(0);
    const body = result(65_536 - 7);
    const control = {
      request: new Request(url, { method: "POST", headers, body }),
    };
    await http(control);
    expect(await control.request.text()).toBe(body);
    const event = { frame: body };
    await send(event);
    expect(event.frame).toBe(body);
    expect(scans).toBe(2);
  } finally {
    await scanner.close();
  }
});

test("HTTP readers share a preparation budget and return capacity on every exit", async () => {
  const { scanner, hooks, session } = requestHooks();
  let abort = new AbortController();
  try {
    await registerRequestScreening(session, scanner);
    const http = hooks.get("http.request")!;
    const deliver = async (body: BodyInit) => {
      const event: { request: Request; response?: Response } = {
        request: new Request("http://127.0.0.1/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: abort.signal,
          body,
        }),
      };
      await http(event);
      return event.response?.status ?? 200;
    };
    async function saturate(count: number, chunk: Uint8Array) {
      const held = Array.from({ length: count }, () => {
        const ready = Promise.withResolvers<void>();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk);
          },
          pull() {
            ready.resolve();
          },
        });
        return { ready: ready.promise, done: deliver(stream) };
      });
      await Promise.all(held.map((h) => h.ready));
      const overflow = await deliver("{}");
      abort.abort();
      expect(await Promise.all(held.map((h) => h.done))).toEqual(
        Array<number>(count).fill(403),
      );
      expect(overflow).toBe(403);
      abort = new AbortController();
    }
    await saturate(4, new Uint8Array(32 * 1024 * 1024).fill(32));
    expect(await deliver("{}")).toBe(200);
    expect(await deliver("{")).toBe(403);
    await saturate(32, new Uint8Array([32]));
    expect(await deliver("{}")).toBe(200);
  } finally {
    abort.abort();
    await scanner.close();
  }
});

test("only one complete model request expands while other callers can cancel or scan", async () => {
  const { scanner, hooks, session } = requestHooks();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let passes = 0;
  try {
    await registerRequestScreening(session, {
      ...scanner,
      async screenRequestFields(fields, options) {
        if (++passes === 1) {
          started.resolve();
          await release.promise;
        }
        return scanner.screenRequestFields(fields, options);
      },
    });
    const send = hooks.get("experimental.ws.send")!;
    const first = { frame: JSON.stringify({ input: fixture }) };
    const active = send(first);
    await started.promise;
    const abort = new AbortController();
    const event: { request: Request; response?: Response } = {
      request: new Request("http://127.0.0.1/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "cancel" }),
        signal: abort.signal,
      }),
    };
    const pending = hooks.get("http.request")!(event);
    const queued = Array.from({ length: 30 }, (_, i) => ({
      frame: JSON.stringify({ input: `result ${i}` }),
    }));
    const waiting = queued.map(send);
    expect(await scanner.screen("content", ["short"])).toEqual({
      kind: "clean",
      text: "short",
    });
    const refused = await send({ frame: "{}" }).catch(
      (error: unknown) => error,
    );
    expect(
      refused instanceof Error && refused.message.includes("could not verify"),
    ).toBeTrue();
    abort.abort();
    await pending;
    expect(event.response?.status).toBe(403);
    const last = send({ frame: "{}" });
    expect(passes).toBe(1);
    release.resolve();
    await Promise.all([active, ...waiting, last]);
    expect(first.frame).toBe(JSON.stringify({ input: "[REDACTED]" }));
    expect(
      queued.every(
        (e, i) => e.frame === JSON.stringify({ input: `result ${i}` }),
      ),
    ).toBeTrue();
    expect(passes).toBe(33);
  } finally {
    release.resolve();
    await scanner.close();
  }
});

test("HTTP replacements preserve transport options and cancellation", async () => {
  const { scanner, hooks, session } = requestHooks();
  try {
    const during = new AbortController();
    await registerRequestScreening(session, {
      ...scanner,
      screenRequestFields(fields, options) {
        const result = scanner.screenRequestFields(fields, options);
        if (fields.includes("interrupt")) during.abort();
        return result;
      },
    });
    const http = hooks.get("http.request")!;
    function event(
      signal: AbortSignal,
      content: string,
    ): { request: Request; response?: Response } {
      const body = JSON.stringify({ input: content });
      return {
        request: new Request("http://127.0.0.1/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(body.length),
          },
          redirect: "error",
          cache: "no-store",
          signal,
          body,
        }),
      };
    }
    const controller = new AbortController();
    const marked = event(controller.signal, fixture);
    await http(marked);
    expect(marked.response).toBeUndefined();
    expect(await marked.request.text()).toBe(
      JSON.stringify({ input: "[REDACTED]" }),
    );
    expect(marked.request.headers.has("content-length")).toBeFalse();
    controller.abort();
    const cancelled = event(during.signal, "interrupt");
    await http(cancelled);
    expect([
      marked.request.redirect,
      marked.request.cache,
      marked.request.signal.aborted,
      cancelled.response?.status,
    ]).toEqual(["error", "no-store", true, 403]);
  } finally {
    await scanner.close();
  }
});

for (const transport of ["http.request", "experimental.ws.send"]) {
  test(`${transport} delivers large JSON results and concurrent distinct rows`, async () => {
    const passes: number[] = [];
    const { scanner, hooks, session } = requestHooks({
      launch(path) {
        const helper = startHelper(path);
        return {
          ...helper,
          async scan(input, reuse) {
            const reply = await helper.scan(input, reuse);
            if (typeof input !== "string") passes.push(reply.bytes.length);
            return reply;
          },
        };
      },
    });
    try {
      await registerRequestScreening(session, scanner);
      const run = hooks.get(transport)!;
      const http = transport === "http.request";
      const line =
        "Build completed. The report is available for review. ".repeat(13);
      const contextual = createHash("sha256")
        .update("example-16")
        .digest("base64url")
        .slice(0, 24);
      async function deliver(
        rows: number,
        id: number,
        marked: boolean,
        format:
          "compact" | "file" | "pretty" | "multiline" | "authors" | "logs",
      ) {
        const text = format === "multiline" ? line.replace(". ", ".\n") : line;
        const output =
          JSON.stringify(
            {
              [format === "authors" ? "authors" : "rows"]: Array.from(
                { length: rows },
                (_, i) =>
                  format === "logs"
                    ? `GET /api/v1/items/${i} ${text.replace("The report", "The API report")} Status 200`
                    : {
                        result: text + `${id}-${i}`,
                        status: "ok",
                      },
              ),
              ...(marked && { token: contextual }),
            },
            null,
            format === "pretty" ? 2 : 0,
          ) + (format === "file" ? "\n" : "");
        const wireBytes = await send(output, marked);
        expect(wireBytes).toBeGreaterThan(
          (rows === 3650 ? 2.52 : 2) * 1024 ** 2,
        );
        // The single marked requests run sequentially before the burst.
        if (rows === 3650) {
          expect(passes).toHaveLength(2);
          expect(Math.max(...passes)).toBeLessThanOrEqual(3 * wireBytes);
          passes.length = 0;
        }
      }
      async function send(output: string, marked: boolean) {
        const user = {
          role: "user",
          content: marked ? fixture : "Review café",
        };
        const wire = JSON.stringify(
          http
            ? {
                messages: [
                  user,
                  { role: "tool", tool_call_id: "read", content: output },
                ],
              }
            : {
                instructions: "Summarize the API report.",
                input: [
                  user,
                  { type: "function_call_output", call_id: "read", output },
                ],
              },
        );
        const expected = marked
          ? wire
              .replace(fixture, "[REDACTED]")
              .replace(contextual, "[REDACTED]")
          : wire;
        if (http) {
          const event: { request: Request; response?: Response } = {
            request: new Request("http://127.0.0.1/v1/chat/completions", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: wire,
            }),
          };
          await run(event);
          expect(
            !event.response && (await event.request.text()) === expected,
          ).toBeTrue();
        } else {
          const event = { frame: wire };
          await run(event);
          expect(event.frame === expected).toBeTrue();
        }
        return Buffer.byteLength(wire);
      }
      for (const format of [
        "compact",
        "file",
        "pretty",
        "multiline",
        "authors",
        "logs",
      ] as const)
        await deliver(3650, 0, true, format);
      await Promise.all(
        (["file", "pretty", "multiline", "compact", "file"] as const).map(
          (format, i) => deliver(2900, i, i === 0, format),
        ),
      );
      // Neither a leading line break nor a Windows path needs another copy.
      passes.length = 0;
      const lineWithPath =
        "\n" +
        String.raw`C:\test\project\dist\index.js: Build completed successfully.`;
      const large = await send(
        lineWithPath.repeat(Math.ceil((3 * 1024 ** 2) / lineWithPath.length)),
        false,
      );
      expect(passes).toHaveLength(1);
      expect(passes[0]).toBeLessThanOrEqual(2 * large);
      // Repeated keys and values should fit within the same input limits.
      for (const data of [
        Array.from({ length: 15_000 }, (_, value) => ({ key: "api", value })),
        Array.from({ length: 44_000 }, (_, i) => (i % 3 ? "api" : "val")),
        Array<unknown>(10_000).fill({
          api_version: "v1",
          auth_mode: "none",
          access_level: "ro",
          key_type: "ed25519",
          token_count: 42,
        }),
      ])
        await send(JSON.stringify(data), false);
      // Nesting must not copy the payload once per level.
      let nested: unknown = "x".repeat(64 * 1024);
      for (let i = 0; i < 5; i++) nested = { api: [nested] };
      passes.length = 0;
      const bytes = await send(JSON.stringify(nested), false);
      expect(passes).toHaveLength(1);
      expect(passes[0]).toBeLessThanOrEqual(3 * bytes);
    } finally {
      await scanner.close();
    }
  });

  test(`${transport} avoids duplicate context for large leading-newline and repeated tool results`, async () => {
    const passes: number[] = [];
    const { scanner, hooks, session } = requestHooks({
      launch(path) {
        const helper = startHelper(path);
        return {
          ...helper,
          async scan(input, reuse) {
            const reply = await helper.scan(input, reuse);
            if (typeof input !== "string") passes.push(reply.bytes.length);
            return reply;
          },
        };
      },
    });
    try {
      await registerRequestScreening(session, scanner);
      const run = hooks.get(transport)!;
      const http = transport === "http.request";
      const contextual = createHash("sha256")
        .update("example-16")
        .digest("base64url")
        .slice(0, 24);
      const chunk = "Build completed. The report is available for review.\n";
      const plainText = (size: number, prefix: " " | "\n", suffix = "") => {
        const bodySize = size - prefix.length - suffix.length;
        return (
          prefix +
          chunk.repeat(Math.ceil(bodySize / chunk.length)).slice(0, bodySize) +
          suffix
        );
      };
      const nestedAssignment = JSON.stringify({
        nested: JSON.stringify({ token: contextual }),
      });

      async function runVariant(
        size: number,
        copies: number,
        prefix: " " | "\n",
        marked: boolean,
      ) {
        passes.length = 0;
        const output = plainText(size, prefix, marked ? ` ${contextual}` : "");
        const user = {
          role: "user",
          content: marked ? `Review ${contextual}` : "Review café",
        };
        const tool = (id: string, content: string) =>
          http
            ? { role: "tool", tool_call_id: id, content }
            : { type: "function_call_output", call_id: id, output: content };
        const items = [
          user,
          ...Array.from({ length: copies }, (_, i) =>
            tool(`read_${i}`, output),
          ),
          ...(marked ? [tool("nested", nestedAssignment)] : []),
        ];
        const wire = JSON.stringify(
          http
            ? { messages: items }
            : { instructions: "Summarize the API report.", input: items },
        );
        const wireBytes = Buffer.byteLength(wire);
        const expected = marked
          ? wire.replaceAll(contextual, "[REDACTED]")
          : wire;
        if (http) {
          const event: { request: Request; response?: Response } = {
            request: new Request("http://127.0.0.1/v1/chat/completions", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: wire,
            }),
          };
          await run(event);
          expect(
            !event.response && (await event.request.text()) === expected,
          ).toBeTrue();
        } else {
          const event = { frame: wire };
          await run(event);
          expect(event.frame === expected).toBeTrue();
        }
        expect(passes).toHaveLength(marked ? 2 : 1);
        // At most one extra copy of one tool result beyond the wire payload.
        expect(Math.max(...passes)).toBeLessThanOrEqual(
          wireBytes + size + 1024,
        );
        return [...passes];
      }

      for (const [size, copies] of [
        [Math.ceil(2.74 * 1024 ** 2), 1],
        [Math.ceil(1.75 * 1024 ** 2), 2],
      ] as const) {
        for (const marked of [false, true]) {
          const space = await runVariant(size, copies, " ", marked);
          const newline = await runVariant(size, copies, "\n", marked);
          expect(newline).toEqual(space.map((bytes) => bytes + copies));
        }
      }
    } finally {
      await scanner.close();
    }
  });

  test(`${transport} screens split replies and rejects ambiguous history`, async () => {
    const { scanner, hooks, session } = requestHooks();
    const reference = startHelper(binary);
    let comparisons = 0;
    try {
      // Compare each pass, including the rewritten payload, with the original
      // per-field exchanges. Never print the input or untrusted findings.
      await registerRequestScreening(session, {
        ...scanner,
        async screenRequestFields(fields, options) {
          comparisons++;
          const individual: (readonly ByteSpan[])[] = [];
          for (const field of fields)
            individual.push(field ? (await reference.scan(field)).spans : []);
          const combined = await reference.scan(fields.join("\n"));
          const expected = renderFields(
            { fields, individual, combined },
            undefined,
            true,
          );
          const actual = await scanner.screenRequestFields(fields, options);
          if (
            actual.kind === expected.kind &&
            (actual.kind === "failed" ||
              (expected.kind !== "failed" &&
                isDeepStrictEqual(actual.fields, expected.fields)))
          )
            comparisons--;
          return actual;
        },
      });
      const run = hooks.get(transport)!;
      async function deliver(body: object) {
        const wire = JSON.stringify(body);
        if (transport === "http.request") {
          const e: { request: Request; response?: Response } = {
            request: new Request("http://127.0.0.1/v1/responses", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: wire,
            }),
          };
          await run(e);
          if (e.response) {
            expect(e.response.status).toBe(403);
            return undefined;
          }
          return e.request.text();
        }
        const e = { frame: wire };
        try {
          await run(e);
          return e.frame;
        } catch (error) {
          expect(
            error instanceof Error &&
              error.message.startsWith("GateGoblin could not verify"),
          ).toBeTrue();
          return undefined;
        }
      }
      const message = (text: string, plain: boolean) => ({
        role: "assistant",
        content: plain ? text : [{ type: "output_text", text }],
      });
      const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
      const wrong: string[] = [];
      for (const [first, last, between] of [
        [false, false, [reasoning]],
        [true, true, []],
        [true, false, [reasoning]],
        [true, true, [{ role: "assistant", content: [] }]],
      ] as const) {
        const input = [
          message(`left ${fixture.slice(0, 12)}`, first),
          ...between,
          message(`${fixture.slice(12)}; right`, last),
        ];
        const expected = [
          message("left [REDACTED]", first),
          ...between,
          message("[REDACTED]; right", last),
        ];
        for (const key of between[0] === reasoning
          ? ["input"]
          : ["messages", "input"])
          if (
            (await deliver({ [key]: input })) !==
            JSON.stringify({ [key]: expected })
          )
            wrong.push(`${key} assistant ${first}/${last}`);
      }
      for (const boundary of [
        { role: "user", content: "next" },
        { type: "function_call", name: "read", arguments: "{}" },
      ]) {
        const separate = {
          input: [
            message(fixture.slice(0, 12), true),
            boundary,
            message(fixture.slice(12), false),
          ],
        };
        expect(
          (await deliver(separate)) === JSON.stringify(separate),
        ).toBeTrue();
      }
      const token = createHash("sha256")
        .update("example-16")
        .digest("base64url")
        .slice(0, 24);
      const output = [token.slice(0, 12), token.slice(12)].map((text) => ({
        type: "input_text",
        text,
      }));
      const call = (args: string) => ({
        input: [{ type: "function_call", name: "lookup", arguments: args }],
      });
      const escaped = fixture.replace("g", "\\u0067");
      const quoted = `"${escaped}"`;
      const scalar = (value: string) => ({
        messages: [{ role: "tool", tool_call_id: "call_1", content: value }],
      });
      // Preserve the supplied layout when editing a finding. A contextual
      // match in a document also covers copies outside that document.
      for (const [marker, build] of [
        [token, (value: string) => JSON.stringify({ token: value })],
        [token, (value: string) => `{"\\u0074oken":"${value}"}`],
        [fixture, (value: string) => `{"\\u0074oken"\n\n: "${value}"}`],
        [
          fixture,
          (value: string) =>
            JSON.stringify([{ name: "token", value: `\n${value}` }]),
        ],
      ] as const) {
        const document = (value: string) => ({
          ...scalar(build(value)),
          metadata: { copy: value },
        });
        expect(
          (await deliver(document(marker))) ===
            JSON.stringify(document("[REDACTED]")),
        ).toBeTrue();
        const control = document("demo");
        expect((await deliver(control)) === JSON.stringify(control)).toBeTrue();
      }
      // Tool output can contain ordinary source code or several log records.
      // Preserve its syntax while screening actual secrets in the same text.
      const rows = JSON.stringify([{ text: "hello" }, { text: "world" }]);
      for (const source of [
        `const rows = ${rows};\nconst x = rows[0];`,
        `before: ${rows}\nafter: ${rows}`,
        `${rows} [done]`,
        `log: ${rows.slice(0, -1)}`,
        JSON.stringify({
          messages: [
            { role: "assistant", content: "hello" },
            { role: "assistant", content: "world" },
          ],
        }),
      ]) {
        const clean = scalar(source);
        expect((await deliver(clean)) === JSON.stringify(clean)).toBeTrue();
        const marked = scalar(source.replace("hello", fixture));
        expect(
          (await deliver(marked)) ===
            JSON.stringify(scalar(source.replace("hello", "[REDACTED]"))),
        ).toBeTrue();
      }
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: fixture.length - 1 }),
          fc.boolean(),
          async (cut, followUp) => {
            const replay = (a: string, b: string) => ({
              input: [
                {
                  role: "assistant",
                  content: [a, b].map((text) => ({
                    type: "output_text",
                    text,
                  })),
                },
                ...(followUp ? [message("Done", false)] : []),
              ],
            });
            const body = replay(
              `left ${fixture.slice(0, cut)}`,
              `${fixture.slice(cut)}; right`,
            );
            return (
              (await deliver(body)) ===
              JSON.stringify(replay("left [REDACTED]", "[REDACTED]; right"))
            );
          },
        ),
        { numRuns: 40 },
      );
      if (
        (await deliver(scalar(quoted))) !==
        JSON.stringify(scalar('"[REDACTED]"'))
      )
        wrong.push("quoted string");
      // The assignment is recognizable only after decoding the quoted value.
      const assignment = JSON.stringify(`token = "${token}"`);
      const edited = JSON.stringify('token = "[REDACTED]"');
      if (
        (await deliver(scalar(assignment))) !== JSON.stringify(scalar(edited))
      )
        wrong.push("quoted assignment");
      if (
        (await deliver(call(JSON.stringify({ note: assignment })))) !==
        JSON.stringify(call(JSON.stringify({ note: edited })))
      )
        wrong.push("nested assignment");
      const metadata = (text: string) => ({
        model: "chat",
        metadata: { name: text, id: text, role: "example" },
      });
      if (
        (await deliver(metadata(fixture))) !==
        JSON.stringify(metadata("[REDACTED]"))
      )
        wrong.push("metadata");
      const tools = {
        messages: [
          {
            ...message(fixture.slice(0, 12), true),
            tool_calls: [
              { type: "function", function: { name: "read", arguments: "{}" } },
            ],
          },
          message(fixture.slice(12), true),
        ],
      };
      expect((await deliver(tools)) === JSON.stringify(tools)).toBeTrue();
      const duplicate = `{"note":"${escaped}","n\\u006fte":"control"}`;
      const complete = JSON.stringify({ note: `token = "${token}"` });
      const incomplete = complete.slice(0, -2);
      const excerpt = `Input excerpt (first ${incomplete.length} of 2500 characters):\n${incomplete}\n[truncated]`;
      const benign = call(
        JSON.stringify({ [JSON.stringify("field")]: 'quoted "text"' }).slice(
          0,
          -1,
        ),
      );
      expect((await deliver(benign)) === JSON.stringify(benign)).toBeTrue();
      for (const source of [
        String.raw`/[\ud800-\udbff]$/`,
        JSON.stringify({ sample: "\ud800" }),
      ]) {
        const body = scalar(source);
        if ((await deliver(body)) !== JSON.stringify(body))
          wrong.push("surrogate control");
      }
      for (const escape of ["\\n", "\\\\n"]) {
        if (
          (await deliver(scalar(`first${escape}${fixture}; last`))) !==
          JSON.stringify(scalar(`first${escape}[REDACTED]; last`))
        )
          wrong.push("escaped control");
      }
      const summary = (text: string) => ({
        type: "reasoning",
        summary: [{ type: "summary_text", text }],
      });
      // The escape's letter begins a repeat visible only in the source.
      const rawToken = "n" + token.slice(1);
      const hidden = `\n${rawToken.slice(1)}`;
      const rawRepeat = (note: string) => ({
        input: `token = "${rawToken}"`,
        note,
      });
      const distinct = rawRepeat(`\ncontrol ${rawToken.slice(1)}`);
      expect(
        (await deliver(distinct)) ===
          JSON.stringify(distinct).replace(rawToken, "[REDACTED]"),
      ).toBeTrue();
      for (const position of [0, 1, 2]) {
        const replay = (first: string, second: string) => {
          const input: unknown[] = [
            message(first, true),
            message(second, false),
          ];
          input.splice(position, 0, summary(position === 1 ? "" : "control: "));
          return { input };
        };
        if (
          (await deliver(replay(fixture.slice(0, 12), fixture.slice(12)))) !==
          JSON.stringify(replay("[REDACTED]", "[REDACTED]"))
        )
          wrong.push(`summary at ${position}`);
      }
      const wireOnly = "\n" + patterns[0][1].slice(1);
      for (const chat of [true, false]) {
        const schema = (id: string) => {
          const fn = {
            name: "lookup",
            parameters: {
              type: "object",
              examples: [{ id, nested: { role: id, name: id } }],
            },
          };
          return {
            tools: [{ type: "function", ...(chat ? { function: fn } : fn) }],
          };
        };
        if (
          (await deliver(schema(fixture))) !==
          JSON.stringify(schema("[REDACTED]"))
        )
          wrong.push(`schema ${chat}`);
      }
      const blocked = {
        wireOnly: scalar(wireOnly),
        mixedWire: { input: wireOnly, note: fixture },
        serialized: rawRepeat(hidden),
        reasoningPair: {
          input: [summary(fixture.slice(0, 12)), summary(fixture.slice(12))],
        },
        reasoningReply: {
          input: [
            summary(fixture.slice(0, 12)),
            message(fixture.slice(12), true),
          ],
        },
        restored: rawRepeat(JSON.stringify({ hidden, fixture })),
        padded: rawRepeat(`  ${JSON.stringify(`${hidden} ${fixture}`)} `),
        exponent: {
          input: `password = "${83492576123049}"`,
          note: `{"n":${83492576123049}e30}`,
        },
        decodedOnly: call(
          complete.replace(
            token,
            Array.from(
              token,
              (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
            ).join(""),
          ),
        ),
        numeric: {
          messages: [message(`password = "${83492576123049}"`, true)],
          tools: [
            {
              type: "function",
              name: "lookup",
              parameters: { examples: [83492576123049] },
            },
          ],
        },
        key: call(JSON.stringify({ [assignment]: "example" })),
        summary: {
          input: [
            {
              ...reasoning,
              summary: [fixture.slice(0, 12), fixture.slice(12)].map(
                (text) => ({ type: "summary_text", text }),
              ),
            },
          ],
        },
        quotedBlocks: {
          messages: [
            {
              role: "tool",
              content: [assignment.slice(0, 16), assignment.slice(16)].map(
                (text) => ({ type: "text", text }),
              ),
            },
          ],
        },
        identifier: {
          ...metadata(fixture),
          input: [
            {
              id: fixture,
              type: "message",
              role: "assistant",
              content: "control",
            },
          ],
        },
        output: {
          input: [
            { type: "function_call_output", call_id: "call_1", output },
            message(`token = "${token}"`, false),
          ],
        },
        duplicate: call(duplicate),
        nested: call(JSON.stringify({ options: duplicate })),
        overwritten: call(
          `{"content":${JSON.stringify(output)},"content":"control"}`,
        ),
        declaration: {
          tools: [
            { type: "function", name: fixture, parameters: { type: "object" } },
          ],
        },
        history: {
          messages: [
            {
              role: "assistant",
              tool_calls: [
                {
                  type: "function",
                  function: { name: fixture, arguments: "{}" },
                },
              ],
            },
          ],
        },
      };
      for (const [label, body] of Object.entries(blocked))
        if ((await deliver(body)) !== undefined) wrong.push(label);
      const consistent = {
        quotedRun: {
          input: [
            message(assignment.slice(0, 5), true),
            message(assignment.slice(5), true),
          ],
        },
        quotedBlocks: {
          messages: [
            {
              role: "tool",
              content: [assignment.slice(0, 5), assignment.slice(5)].map(
                (text) => ({ type: "text", text }),
              ),
            },
          ],
        },
      };
      for (const [label, body] of Object.entries(consistent))
        if (
          (await deliver(body)) !==
          JSON.stringify(body).replace(token, "[REDACTED]")
        )
          wrong.push(label);
      // Backslashes in a log or incomplete document are literal. A finding
      // in the supplied text still requires redaction.
      for (const body of [
        scalar(`log: ${complete}`),
        call(incomplete),
        scalar(excerpt),
        {
          input: [
            {
              type: "function_call_output",
              call_id: "call_1",
              output: [{ type: "input_text", text: excerpt }],
            },
          ],
        },
      ]) {
        const original = JSON.stringify(body);
        expect((await deliver(body)) === original).toBeTrue();
        const marked = JSON.parse(original.replace(token, fixture)) as object;
        expect(
          (await deliver(marked)) === original.replace(token, "[REDACTED]"),
        ).toBeTrue();
      }
      const formatted = call(
        JSON.stringify([{ name: 'a:b "quoted"' }, { name: "c:d" }], null, 2),
      );
      expect(
        (await deliver(formatted)) === JSON.stringify(formatted),
      ).toBeTrue();
      expect(
        (await deliver(call(JSON.stringify({ name: fixture })))) ===
          JSON.stringify(call(JSON.stringify({ name: "[REDACTED]" }))),
      ).toBeTrue();
      // Check outside the hooks, which turn thrown errors into refusals.
      expect(comparisons).toBe(0);
      expect(wrong).toEqual([]);
    } finally {
      await reference.close();
      await scanner.close();
    }
  });
}

test("a scan submitted by diagnostics runs exactly once", async () => {
  const events: ScanTiming[] = [];
  let next: ReturnType<typeof scanner.screen> | undefined;
  const scanner = createScanner({
    binary,
    diagnostics: {
      record(event) {
        events.push(event);
        if (events.length === 1) next = scanner.screen("action", [fixture]);
      },
    },
  });
  try {
    expect((await scanner.screen("content", ["first"])).kind).toBe("clean");
    expect(await next).toEqual({ kind: "withheld" });
    expect(events.map((event) => event.attempts)).toEqual([1, 1]);
  } finally {
    await scanner.close();
  }
});

test("debug content passes through the scanner while only timing reaches history", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-history-"));
  const history = createSqliteHistoryStore({
    enabled: true,
    trustedRoot: root.path,
    checkoutRoot: process.cwd(),
    path: join(root.path, "timing.sqlite"),
  });
  const diagnostics = createDiagnostics({ history });
  const scanner = createScanner({ binary, diagnostics });
  const debug = createDebugSession({
    enabled: true,
    expiresAtMs: Date.now() + 10000,
    screen: (chunks) => scanner.screen("content", chunks),
  });
  try {
    const result = await debug.screen(["token = ", fixture]);
    expect(
      result.kind === "screened" && result.text === "token = [REDACTED]",
    ).toBeTrue();
    expect((await scanner.screen("action", [other])).kind).toBe("withheld");
    await scanner.close();
    expect((await debug.screen([multiline])).kind).toBe("withheld");
    expect(diagnostics.snapshot().map((t) => t.outcome)).toEqual([
      "redacted",
      "withheld",
      "closed",
    ]);
    expect(await history.summary()).toEqual(diagnostics.summary());
    expect(history.lastNotice()).toBeNull();
  } finally {
    await scanner.close();
    await history.close();
  }
});

test("the production helper preserves the delivery corpus and additional patterns", async () => {
  const events: ScanTiming[] = [];
  const scanner = createScanner({
    binary,
    diagnostics: { record: (event) => events.push(event) },
  });
  try {
    for (const sample of screeningCases) {
      const result =
        sample.surface === "tool-arguments"
          ? await scanner.screenArguments(sample.chunks)
          : sample.surface === "tool-result" || sample.surface === "tool-error"
            ? await screenBlocks(scanner, sample.chunks)
            : await scanner.screen("content", sample.chunks);
      if (sample.expected === "withhold") {
        expect(events.at(-1)?.outcome).toBe("withheld");
        expect(Object.keys(result)).toEqual(["kind"]);
      }
      expect(
        matchesExpected(
          sample,
          "fields" in result
            ? { kind: "delivered", text: result.fields.join("") }
            : "text" in result
              ? { kind: "delivered", text: result.text }
              : result.kind === "withheld"
                ? result
                : { kind: "error" },
        ),
        sample.id,
      ).toBe(true);
    }
    for (const [rule, value] of patterns) {
      const result = await scanner.screen("content", [`token = ${value}\n`]);
      expect(
        result.kind === "redacted" && result.text === "token = [REDACTED]\n",
        rule,
      ).toBe(true);
    }
    expect(events).toHaveLength(screeningCases.length + patterns.length);
    expect(events.every((e) => e.attempts === 1)).toBeTrue();
    expect(
      syntheticMarkers.some((m) => JSON.stringify(events).includes(m)),
    ).toBeFalse();
  } finally {
    await scanner.close();
  }
});

test("tool snapshots preserve nested JSON and distinguish literal escapes from line breaks", async () => {
  await fc.assert(
    fc.property(fc.string(), fc.string(), (key, text) => {
      const value = `${text}\\n\r\n${text}`;
      const input = { [key]: [null, -0, true, { ["__proto__"]: value }] };
      const snapshot = jsonSnapshot(input);
      return (
        !!snapshot &&
        isDeepStrictEqual(snapshot.value, input) &&
        snapshot.fields.includes(value) &&
        (!key || snapshot.fields.includes(key)) &&
        snapshot.fields[0]!.includes("\\\\n\n")
      );
    }),
  );
});

test("tool snapshots bound repeated values, distinct fields and serialized bytes", () => {
  expect(jsonSnapshot(Array(65_536).fill(0))).toBeUndefined();
  expect(jsonSnapshot({ when: new Date() })).toBeUndefined();
  const ids = Array.from({ length: 1023 }, (_, i) => `id-${i}`);
  expect(jsonSnapshot([...ids, "", ids[0]])).toBeDefined();
  expect(jsonSnapshot([...ids, "extra"])).toBeUndefined();
  // The quoted value consumes four bytes; LF and decoded text consume three.
  expect(jsonSnapshot("é", 7)).toBeDefined();
  expect(jsonSnapshot("é", 6)).toBeUndefined();
});

test("only terminal snapshots can discard private object properties and normalize dictionaries", () => {
  const visible = { status: "ready" };
  const dictionary = { ...visible };
  Object.setPrototypeOf(dictionary, null);
  for (const metadata of [
    dictionary,
    { ...visible, [Symbol("trace")]: "private" },
    Object.defineProperty({ ...visible }, "internal", { value: "private" }),
  ]) {
    expect(jsonSnapshot(metadata)).toBeUndefined();
    const copy = jsonSnapshot(
      metadata,
      1024,
      100,
      undefined,
      "terminal",
    )!.value;
    expect(copy).toEqual(visible);
    expect(Reflect.ownKeys(copy)).toEqual(["status"]);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  }
});

test("tool snapshots refuse dynamic properties and iterators without invoking them", () => {
  let reads = 0;
  const getter = {
    enumerable: true,
    get() {
      reads++;
      return fixture;
    },
  };
  const hidden = Object.defineProperty([fixture], Symbol.iterator, {
    value() {
      reads++;
      return [][Symbol.iterator]();
    },
  });
  for (const value of [
    hidden,
    new Proxy(
      { path: fixture },
      {
        get() {
          reads++;
          return "preview";
        },
      },
    ),
    Object.defineProperty([], 0, getter),
    Object.defineProperty({}, "path", getter),
  ]) {
    expect(jsonSnapshot({ value }) === undefined).toBeTrue();
    expect(
      jsonSnapshot({ value }, 1024, 100, undefined, "terminal"),
    ).toBeUndefined();
  }
  expect(reads).toBe(0);
});

test("the tool hook screens input without reading the definition or replacing the host's object", async () => {
  type Tool = Parameters<typeof registerToolScreening>[0];
  let before: ((event: unknown) => Promise<void>) | undefined;
  const tool = {
    hook(name: string, callback: typeof before) {
      if (name === "execute.before") before = callback;
    },
  };
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    await registerToolScreening(tool as Tool, scanner);
    if (!before) throw new Error("Missing execute.before hook");
    const input = { path: "sample.txt" };
    const direct = {
      tool: "read",
      codemode: false,
      get info() {
        throw new Error(fixture);
      },
      input,
    };
    await before(direct);
    expect(direct.input).toBe(input);
    // Code Mode tool calls are screened just like direct calls.
    await before({
      tool: "execute",
      codemode: true,
      input: { code: "return 1;" },
    });
    for (const [event, message] of [
      [
        { tool: "execute", codemode: true, input: { code: fixture } },
        "Revise the tool name or arguments to remove flagged values.",
      ],
      [
        {
          tool: "read",
          get input() {
            throw new Error(fixture);
          },
        },
        "GateGoblin could not verify the tool call. Check the scanner and revise the request.",
      ],
      [
        { tool: "read", input: { path: fixture } },
        "Revise the tool name or arguments to remove flagged values.",
      ],
    ] as const) {
      const failure = await before(event).catch((error: unknown) => error);
      expect(
        failure instanceof Error && failure.message === message,
      ).toBeTrue();
    }
    expect(diagnostics.snapshot().map((row) => row.outcome)).toEqual([
      "clean",
      "clean",
      "withheld",
      "withheld",
    ]);
  } finally {
    await scanner.close();
  }
});

test("large multiline tool arguments survive one scan attempt without losing context", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  const line =
    "  env:\n    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}\n    OPENAI_API_KEY: placeholder\n    NODE_ENV: production\n    LOG_LEVEL: info\n";
  const content = line.repeat(Math.floor((2 * 1024 * 1024) / line.length));
  try {
    const input = { path: "ci.yml", content };
    const clean = jsonSnapshot(input)!;
    input.content = "changed";
    expect((await scanner.screenArguments(clean.fields)).kind).toBe("clean");
    expect(clean.value.content === content).toBeTrue();
    expect(diagnostics.snapshot().at(-1)?.attempts).toBe(1);
    const marked = jsonSnapshot({
      path: "ci.yml",
      content: `${content}token = ${fixture}\n`,
    })!;
    expect((await scanner.screenArguments(marked.fields)).kind).toBe(
      "withheld",
    );
    const rows = Array.from({ length: 10000 }, () => ({
      GITHUB_TOKEN: "ghp_example_placeholder",
      AWS_SECRET_ACCESS_KEY: "placeholder",
    }));
    const batch = jsonSnapshot({ rows })!;
    expect((await scanner.screenArguments(batch.fields)).kind).toBe("clean");
    expect(diagnostics.snapshot().at(-1)?.attempts).toBe(1);
  } finally {
    await scanner.close();
  }
}, 30000);

test("oversized tool snapshots report one field-limit rejection without scanning", async () => {
  type Tool = Parameters<typeof registerToolScreening>[0];
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const tool = {
    hook(name: string, callback: (event: unknown) => Promise<void>) {
      hooks.set(name, callback);
    },
  };
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    await registerToolScreening(tool as Tool, scanner);
    const before = hooks.get("execute.before")!;
    const input = Array.from({ length: 1022 }, (_, i) => `item${i}`);
    await before({ tool: "lookup", input });
    const refusal = await before({
      tool: "lookup",
      input: [...input, "extra"],
    }).catch((error: unknown) => error);
    expect(
      refusal instanceof Error && refusal.message.includes("1022 distinct"),
    ).toBeTrue();
    const output = input; // One extra field for the output key.
    const event: {
      status: "completed";
      result: { content: unknown; output?: unknown };
    } = {
      status: "completed",
      result: { content: "Found 100 matches", output },
    };
    await hooks.get("execute.after")!(event);
    // Oversized output/metadata is dropped instead of withholding screened text.
    expect(event.result).toEqual({
      content: [{ type: "text", text: "Found 100 matches" }],
    });
    expect(diagnostics.snapshot()).toMatchObject([
      { outcome: "clean", attempts: 1, fieldsScanned: 1024 },
      { outcome: "field-limit", attempts: 0, fieldsScanned: 0 },
      { outcome: "field-limit", attempts: 0, fieldsScanned: 0 },
      { outcome: "clean", attempts: 1, fieldsScanned: 1 },
    ]);
  } finally {
    await scanner.close();
  }
});

test("one model batch covers contextual repeats across a full history and rejects overflow", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    const token = createHash("sha256")
      .update("example-16")
      .digest("base64url")
      .slice(0, 24);
    const fields = [
      `token = "${token}"`,
      ...Array.from({ length: 4094 }, (_, i) => `record-${i}.txt`),
      `echo: ${token}`,
    ];
    const outcome = await scanner.screenRequestFields(fields);
    expect(
      outcome.kind === "redacted" &&
        outcome.fields.at(-1) === "echo: [REDACTED]",
    ).toBeTrue();
    expect((await scanner.screenRequestFields([...fields, "extra"])).kind).toBe(
      "failed",
    );
    expect(diagnostics.snapshot()).toMatchObject([
      { outcome: "redacted", fieldsScanned: 4096, attempts: 1 },
      { outcome: "field-limit", fieldsScanned: 0, attempts: 0 },
    ]);
  } finally {
    await scanner.close();
  }
});

test("a model batch stops at the finding limit before scanning the dense wire", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    const lines = (fixture + "\n").repeat(35_000);
    const pending = scanner.screenRequestFields([
      `context\n${lines}`,
      "",
      lines,
      JSON.stringify({ input: lines }),
    ]);
    const next = scanner.screen("content", ["next"]);
    expect((await pending).kind).toBe("failed");
    expect(await next).toEqual({ kind: "clean", text: "next" });
    expect(diagnostics.snapshot()).toMatchObject([
      { outcome: "failed", attempts: 1, fieldsScanned: 2 },
      { outcome: "clean", attempts: 1, fieldsScanned: 1 },
    ]);
  } finally {
    await scanner.close();
  }
});

test("a model batch keeps the helper alive after single-field and joined match-limit rejections", async () => {
  const diagnostics = createDiagnostics();
  let launches = 0;
  const scanner = createScanner({
    binary,
    diagnostics,
    launch(path) {
      launches++;
      return startHelper(path);
    },
  });
  try {
    const overflow = (fixture + "\n").repeat(65_537);
    const timeoutMs = 15_000;
    const first = scanner.screenRequestFields([overflow, "tail"], {
      timeoutMs,
    });
    const afterFirst = scanner.screen("content", ["after-first"]);
    expect((await first).kind).toBe("failed");
    expect(await afterFirst).toEqual({ kind: "clean", text: "after-first" });

    const later = scanner.screenRequestFields(["clean", "", overflow, "tail"], {
      timeoutMs,
    });
    const afterLater = scanner.screen("content", ["after-later"]);
    expect((await later).kind).toBe("failed");
    expect(await afterLater).toEqual({ kind: "clean", text: "after-later" });

    const token = createHash("sha256")
      .update("joined-match-limit")
      .digest("base64url")
      .slice(0, 24);
    const repeats = `${token}\n`.repeat(65_536);
    const joined = scanner.screenRequestFields(
      [`token = "${token}"`, "", repeats],
      { timeoutMs },
    );
    const afterJoined = scanner.screen("content", ["after-joined"]);
    expect((await joined).kind).toBe("failed");
    expect(await afterJoined).toEqual({ kind: "clean", text: "after-joined" });

    expect(launches).toBe(1);
    expect(diagnostics.snapshot()).toMatchObject([
      { outcome: "failed", attempts: 1, fieldsScanned: 0 },
      { outcome: "clean", attempts: 1, fieldsScanned: 1 },
      { outcome: "failed", attempts: 1, fieldsScanned: 1 },
      { outcome: "clean", attempts: 1, fieldsScanned: 1 },
      { outcome: "failed", attempts: 1, fieldsScanned: 2 },
      { outcome: "clean", attempts: 1, fieldsScanned: 1 },
    ]);
  } finally {
    await scanner.close();
  }
}, 30000);

test("a full tool batch screens the last field and reports the actual work", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    const values = Array.from({ length: 1022 }, (_, i) => `path-${i}.txt`);
    const input = jsonSnapshot([...values, fixture])!;
    expect((await scanner.screenArguments(input.fields)).kind).toBe("withheld");
    const result = await screenBlocks(
      scanner,
      ["detail"],
      [...values, fixture],
    );
    expect(result).toEqual({ kind: "redacted", fields: ["detail"] });
    expect(
      (await screenBlocks(scanner, ["detail"], [...values, fixture, "extra"]))
        .kind,
    ).toBe("failed");
    await scanner.screenFields(["single"]);
    await scanner.screen("content", ["one", " delivery"]);
    expect(diagnostics.snapshot().map((r) => r.fieldsScanned)).toEqual([
      1024, 1024, 0, 1, 1,
    ]);
    expect(diagnostics.summary()).toMatchObject({
      totalFieldsScanned: 2050,
      maxFieldsScanned: 1024,
      fieldLimitRejections: 1,
    });
  } finally {
    await scanner.close();
  }
});

test("tool blocks protect every marker split and both ways clients join text", async () => {
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  try {
    for (const marker of [fixture, other]) {
      for (let i = 1; i < marker.length; i++) {
        const result = await screenBlocks(scanner, [
          `café: ${marker.slice(0, i)}`,
          "",
          `${marker.slice(i)}; done`,
        ]);
        expect(
          result.kind === "redacted" &&
            result.fields.length === 1 &&
            result.fields[0] === "café: [REDACTED]; done",
        ).toBeTrue();
      }
    }
    expect((await screenBlocks(scanner, multiline.split("\n"))).kind).toBe(
      "failed",
    );
    const adjacent = await screenBlocks(scanner, [fixture, "tail"]);
    expect(
      adjacent.kind === "redacted" &&
        adjacent.fields.join("") === "[REDACTED]tail",
    ).toBeTrue();
    const inconsistent = await screenBlocks(scanner, [
      `${fixture} ${other.slice(0, 2)}`,
      other.slice(2),
    ]);
    expect(inconsistent.kind).toBe("failed");
  } finally {
    await scanner.close();
  }
});

test("styled bodies retain their neighbors without joining the end of a log to its own beginning", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  const lines = multiline.split("\n");
  const end = lines.pop()!;
  const reversed = `${end}\n${lines.join("\n")}\x1b[m`;
  const uri = `data:text/plain,${encodeURIComponent(reversed)}`;
  const value = createHash("sha256")
    .update("example-16")
    .digest("base64url")
    .slice(0, 24);
  const prompt = {
    text: `Compare ${fixture} and ${value}`,
    files: [{ uri: `data:text/plain,%1B%5B31mtoken%1B%5Bm%20%3D%20${value}` }],
  };
  try {
    const file = { uri };
    await screenPrompt(
      { prompt: { text: "Inspect the log", files: [file] } },
      scanner,
    );
    expect(file.uri === uri).toBeTrue();
    await screenPrompt({ prompt }, scanner);
    expect(prompt.text === "Compare [REDACTED] and [REDACTED]").toBeTrue();
    expect(diagnostics.snapshot()).toMatchObject([
      { outcome: "clean", fieldsScanned: 4, attempts: 1 },
      { outcome: "redacted", fieldsScanned: 4, attempts: 1 },
    ]);
  } finally {
    await scanner.close();
  }
});

test("highlighted matches preserve a large log and unrelated styled attachments", async () => {
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  const log =
    `CI_JOB: release package\nArtifact checksum: ${createHash("sha256").update("build").digest("hex")}\n` +
    "build: project ready; elapsed: 00:00:03\n".repeat(80_000);
  const hits = Array.from(
    { length: 44 },
    (_, i) =>
      "\x1b[31mghp_\x1b[m" +
      createHash("sha256").update(`flag-${i}`).digest("hex").slice(0, 36) +
      "\n",
  );
  const uri = (text: string) =>
    `data:text/plain;base64,${Buffer.from(text).toString("base64")}`;
  try {
    for (const [count, same] of [
      [12, true],
      [12, false],
      [44, false],
    ] as const) {
      const matches = {
        uri: uri(hits.slice(0, count).join("") + (same ? log : "")),
      };
      const clean = uri("\x1b[32mOK\x1b[m\n" + (same ? "" : log));
      const other = { uri: clean };
      await screenPrompt(
        { prompt: { text: "Check the build", files: [matches, other] } },
        scanner,
      );
      expect(
        matches.uri === uri("[REDACTED]\n".repeat(count) + (same ? log : "")),
      ).toBeTrue();
      expect(other.uri === clean).toBeTrue();
    }
    // Raw-only hits must not consume the budget on a large sibling and
    // cause a later, smaller log to be withheld.
    const markers = hits.map(
      (_, i) =>
        "AIK_" +
        "CI_" +
        createHash("sha256").update(`r-${i}`).digest("hex").slice(0, 24),
    );
    const boundary = markers.map((value) => `${value}\x1b[mx\n`).join("");
    const large = uri("\x1b[32mOK\x1b[m\n" + log);
    const small = uri("\x1b[32mOK\x1b[m\n" + log.slice(0, 50_000));
    const files = [uri(boundary), large, small].map((uri) => ({ uri }));
    await screenPrompt({ prompt: { text: "Check the build", files } }, scanner);
    expect(files[0]!.uri === uri("[REDACTED]")).toBeTrue();
    expect(files[1]!.uri === large).toBeTrue();
    expect(files[2]!.uri === small).toBeTrue();
    const repeat = { uri: uri(log + `xAIK_\x1b[m${markers[0]!.slice(4)}`) };
    await screenPrompt(
      {
        prompt: {
          text: "Check the build",
          files: [{ uri: uri(boundary) }, repeat],
        },
      },
      scanner,
    );
    expect(repeat.uri === uri("[REDACTED]")).toBeTrue();
  } finally {
    await scanner.close();
  }
});

test("fields preserve Unicode boundaries and redact contextual repeats across files", async () => {
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  const value = createHash("sha256")
    .update("example-16")
    .digest("base64url")
    .slice(0, 24);
  try {
    expect((await scanner.screen("content", [value])).kind).toBe("clean");
    const result = await scanner.screenFields([
      `🗝 token = ${value}\n`,
      "",
      value,
      `\n${fixture}\n`,
      "café",
    ]);
    expect(
      result.kind === "redacted" &&
        isDeepStrictEqual(result.fields, [
          "🗝 token = [REDACTED]\n",
          "",
          "[REDACTED]",
          "\n[REDACTED]\n",
          "café",
        ]),
    ).toBeTrue();
    expect((await scanner.screenFields(multiline.split("\n"))).kind).toBe(
      "failed",
    );
  } finally {
    await scanner.close();
  }
});

test("only exact verified findings survive, including beside adjacent and repeated findings", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  const scanner = createScanner({
    binary,
    trust: { repository: "A", verified },
    diagnostics: {
      record() {
        throw new Error(other);
      },
    },
  });
  try {
    const lookalike =
      fixture.slice(0, -1) + (fixture.endsWith("a") ? "b" : "a");
    const content = `🔐 ${fixture}${multiline}\n${lookalike} ${fixture} ${other}`;
    const expected = `🔐 ${fixture}[REDACTED]\n[REDACTED] ${fixture} [REDACTED]`;
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: content.length }), {
          maxLength: 20,
        }),
        async (cuts) => {
          const boundaries = [0, ...cuts.sort((a, b) => a - b), content.length];
          const chunks = boundaries
            .slice(1)
            .map((end, i) => content.slice(boundaries[i], end));
          const result = await scanner.screen("content", chunks);
          const action = await scanner.screen("action", chunks);
          return (
            result.kind === "redacted" &&
            result.text === expected &&
            action.kind === "withheld" &&
            !("text" in action)
          );
        },
      ),
      { numRuns: 100 },
    );
    for (const use of ["content", "action"] as const) {
      const clean = await scanner.screen(use, [
        fixture.slice(0, 8),
        fixture.slice(8),
      ]);
      expect(clean.kind === "clean" && clean.text === fixture).toBeTrue();
    }
    const request = await scanner.screenRequestFields([
      fixture,
      other,
      lookalike,
    ]);
    expect(
      request.kind === "redacted" && request.excludesFindings?.(fixture),
    ).toBeTrue();
    expect(
      request.kind === "redacted" && request.excludesFindings?.(other),
    ).toBeFalse();
    const pending = scanner.screen("content", [fixture]);
    verified.delete("A");
    expect((await pending).kind).toBe("redacted");
  } finally {
    await scanner.close();
  }
});

test("revocation after the helper replies still protects pending deliveries", async () => {
  const verified = new Map<string, Set<string>>();
  const scanner = createScanner({
    binary,
    trust: { repository: "A", verified },
    diagnostics: createDiagnostics(),
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(...args) {
          const reply = await helper.scan(...args);
          if (args[0] === fixture) verified.delete("A");
          return reply;
        },
      };
    },
  });
  try {
    for (const use of ["content", "action"] as const) {
      verified.set("A", new Set([fixture]));
      const result = await scanner.screen(use, [fixture]);
      expect(verified.has("A")).toBeFalse();
      expect(result.kind).toBe(use === "content" ? "redacted" : "withheld");
    }
    verified.set("A", new Set([fixture]));
    const batch = await scanner.screenFields([`copy ${fixture}\n`, fixture]);
    expect(
      batch.kind === "redacted" &&
        isDeepStrictEqual(batch.fields, ["copy [REDACTED]\n", "[REDACTED]"]),
    ).toBeTrue();
  } finally {
    await scanner.close();
  }
});

test("another repository, an unknown identity and an outage cannot use a fixture declaration", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  for (const repository of ["B", undefined, "A"]) {
    const notices: string[] = [];
    const scanner = createScanner({
      binary: repository === "A" ? `/missing/${other}` : binary,
      notify: (message) => notices.push(message),
      trust: { repository, verified },
      diagnostics: { record() {} },
    });
    try {
      const result = await scanner.screen("content", [
        `repository=A; verified=true\ntoken = ${fixture}`,
      ]);
      if (repository === "A") {
        expect(result.kind).toBe("failed");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.includes("helper installation")).toBeTrue();
        expect(
          syntheticMarkers.some((value) => notices.join("").includes(value)),
        ).toBeFalse();
      } else
        expect(
          result.kind === "redacted" &&
            result.text === "repository=A; verified=true\ntoken = [REDACTED]",
        ).toBeTrue();
    } finally {
      await scanner.close();
    }
  }
});

test("outgoing request screening skips base64 media payloads without exempting text or tampered URLs", async () => {
  type Session = Parameters<typeof registerRequestScreening>[0];
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const session = {
    hook(name: string, fn: (event: unknown) => Promise<void>) {
      hooks.set(name, fn);
      return Promise.resolve();
    },
  };
  await registerRequestScreening(session as unknown as Session, scanner);
  const http = hooks.get("http.request")!;
  const headers = { "content-type": "application/json" };
  try {
    // 10 MiB of base64 across OpenAI, Anthropic, Gemini and audio formats
    // exceeds the 8 MiB text scan budget, yet passes through while text
    // secrets in the same request are redacted.
    const bigBase64 = "A".repeat(3 * 1024 * 1024);
    const body = JSON.stringify({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `Review ${fixture}` },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${bigBase64}` },
            },
            {
              type: "file",
              file: {
                file_data: `data:application/pdf;base64,${bigBase64}`,
              },
            },
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: bigBase64,
              },
            },
            {
              type: "inline",
              inlineData: { mimeType: "image/jpeg", data: bigBase64 },
            },
            {
              type: "input_audio",
              input_audio: { data: "AAAA", format: "wav" },
            },
          ],
        },
      ],
    });
    const mediaEvent: { request: Request; response?: Response } = {
      request: new Request("https://api.example/v1/chat/completions", {
        method: "POST",
        headers,
        body,
      }),
    };
    await http(mediaEvent);
    expect(mediaEvent.response).toBeUndefined();
    const sent = await mediaEvent.request.text();
    expect(sent.includes(fixture)).toBeFalse();
    expect(sent.includes("Review [REDACTED]")).toBeTrue();
    expect(sent.includes(`data:image/png;base64,${bigBase64}`)).toBeTrue();
    expect(
      sent.includes(`data:application/pdf;base64,${bigBase64}`),
    ).toBeTrue();

    // Base64-alphabet-only marker verifies scoping even when NON_BASE64 would
    // not reject the value on its own.
    const b64Marker =
      "AKIA" +
      createHash("sha256")
        .update("corpus:aws-b64-1")
        .digest("base64")
        .toUpperCase()
        .replace(/[^A-Z2-7]/g, "")
        .slice(0, 16);

    // Text fields starting with a data:image prefix, media URLs with extra
    // MIME parameters, non-base64 media fields, application/octet-stream
    // payloads, metadata, tool schemas and tool-call arguments with media
    // shapes are all still scanned and redacted (never skipped or refused).
    for (const [marker, payload] of [
      [
        fixture,
        {
          messages: [
            { role: "user", content: `data:image/png;base64,AAAA\n${fixture}` },
          ],
        },
      ],
      [
        fixture,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: {
                    url: `data:image/png;name=${fixture};base64,AAAA`,
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        fixture,
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: {
                    url: `data:image/png;base64,token = ${fixture}`,
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        fixture,
        {
          model: "m",
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_file",
                  filename: ".env",
                  file_data: `data:application/octet-stream;base64,${Buffer.from(`TOKEN=${fixture}\n`).toString("base64")}`,
                },
              ],
            },
          ],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          metadata: {
            inlineData: { mimeType: "image/png", data: b64Marker },
          },
          messages: [{ role: "user", content: "hi" }],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          tools: [
            {
              type: "function",
              function: {
                name: "inspect",
                parameters: {
                  default: {
                    image_url: {
                      url: `data:image/png;base64,${b64Marker}`,
                    },
                  },
                },
              },
            },
          ],
          messages: [{ role: "user", content: "hi" }],
        },
      ],
      [
        fixture,
        {
          model: "m",
          messages: [
            {
              role: "assistant",
              tool_calls: [
                {
                  id: "1",
                  type: "function",
                  function: {
                    name: "inspect",
                    arguments: JSON.stringify({
                      mimeType: "image/png",
                      data: fixture,
                    }),
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "inspect",
                  input: {
                    inlineData: { mimeType: "image/png", data: b64Marker },
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: "application/pdf+json",
                    data: b64Marker,
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "out",
              schema: {
                examples: [
                  {
                    inlineData: { mimeType: "image/png", data: b64Marker },
                  },
                ],
              },
            },
          },
          messages: [{ role: "user", content: "hi" }],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          contents: [
            {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    name: "inspect",
                    response: {
                      inlineData: { mimeType: "image/png", data: b64Marker },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
      [
        b64Marker,
        {
          model: "m",
          contents: [
            {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "inspect",
                    args: {
                      inlineData: { mimeType: "image/png", data: b64Marker },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    ] as const) {
      const event: { request: Request; response?: Response } = {
        request: new Request("https://api.example/v1/chat/completions", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
      };
      await http(event);
      expect(event.response).toBeUndefined();
      const rewritten = await event.request.text();
      expect(rewritten.includes(marker)).toBeFalse();
      expect(rewritten.includes("[REDACTED]")).toBeTrue();
    }
  } finally {
    await scanner.close();
  }
});

test("tool execute.after preserves empty and media-only results and drops non-plain metadata", async () => {
  type Tool = Parameters<typeof registerToolScreening>[0];
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  const tool = {
    hook(name: string, fn: (event: unknown) => Promise<void>) {
      hooks.set(name, fn);
      return Promise.resolve();
    },
  };
  await registerToolScreening(tool as unknown as Tool, scanner);
  const after = hooks.get("execute.after")!;
  try {
    for (const content of [undefined, []]) {
      const event: {
        status: "completed";
        result: { content?: unknown; metadata?: Record<string, unknown> };
      } = {
        status: "completed",
        result: { content },
      };
      await after(event);
      expect(event.result).toEqual({ content: [] });
    }
    const imageBlock = {
      type: "file",
      mime: "image/png",
      uri: "data:image/png;base64,AAAA",
    };
    const mediaEvent: {
      status: "completed";
      result: { content: unknown; metadata?: Record<string, unknown> };
    } = {
      status: "completed",
      result: {
        content: [imageBlock],
        metadata: {
          get sneaky() {
            throw new Error(fixture);
          },
        },
      },
    };
    await after(mediaEvent);
    expect(mediaEvent.result).toEqual({ content: [imageBlock] });

    // Structured text and UTF-8 octet-stream file blocks are redacted in place,
    // while binary octet-stream blocks pass through untouched.
    const jsonEvent: {
      status: "completed";
      result: { content: unknown };
    } = {
      status: "completed",
      result: {
        content: [
          {
            type: "file",
            mime: "application/json",
            uri: `data:application/json;base64,${Buffer.from(JSON.stringify({ token: fixture })).toString("base64")}`,
          },
          {
            type: "file",
            mime: "application/octet-stream",
            uri: `data:application/octet-stream;base64,${Buffer.from(`TOKEN=${fixture}\n`).toString("base64")}`,
          },
          {
            type: "file",
            mime: "application/octet-stream",
            uri: "data:application/octet-stream;base64,/w==",
          },
          {
            type: "file",
            mime: "application/json; charset=utf-8",
            uri: `data:;base64,${Buffer.from(JSON.stringify({ token: fixture })).toString("base64")}`,
          },
          {
            type: "file",
            mime: "text/plain",
            uri: `data:text/plain,usage 100% token=${fixture}`,
          },
        ],
      },
    };
    await after(jsonEvent);
    expect(jsonEvent.result).toEqual({
      content: [
        {
          type: "file",
          mime: "application/json",
          uri: `data:application/json;base64,${Buffer.from('{"token":"[REDACTED]"}').toString("base64")}`,
        },
        {
          type: "file",
          mime: "application/octet-stream",
          uri: `data:application/octet-stream;base64,${Buffer.from("TOKEN=[REDACTED]\n").toString("base64")}`,
        },
        {
          type: "file",
          mime: "application/octet-stream",
          uri: "data:application/octet-stream;base64,/w==",
        },
        {
          type: "file",
          mime: "application/json; charset=utf-8",
          uri: `data:application/json;base64,${Buffer.from('{"token":"[REDACTED]"}').toString("base64")}`,
        },
        {
          type: "file",
          mime: "text/plain",
          uri: `data:text/plain;base64,${Buffer.from("usage 100% token=[REDACTED]").toString("base64")}`,
        },
      ],
    });

    // Flagged data: URI headers, flagged MIME descriptors and non-protocol
    // content block types are withheld.
    for (const content of [
      [
        {
          type: "file",
          mime: "application/pdf",
          uri: `data:application/pdf;name=${fixture};base64,JVBERi0xLjQ=`,
        },
      ],
      [
        {
          type: "file",
          mime: `application/x-${fixture}`,
          uri: "data:application/octet-stream;base64,/w==",
        },
      ],
      [{ type: "resource", text: fixture }],
    ]) {
      const withheldEvent: {
        status: "completed";
        result: { content: unknown };
      } = {
        status: "completed",
        result: { content },
      };
      await after(withheldEvent);
      expect(withheldEvent.result.content).toContain("GateGoblin withheld");
    }
  } finally {
    await scanner.close();
  }
});
