import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_GUIDANCE } from "../../src/adapters/opencode/server.ts";
import { passReadiness, writeHelper } from "../scanner-fixture.ts";
import { failureReport } from "../property-failure.ts";
import { syntheticMarkers } from "../screening-corpus.ts";
import { install } from "./install.ts";
import { completion, containsText } from "./provider.ts";
import {
  createSession,
  project,
  record,
  sessionEvents,
  withServer,
} from "./server.ts";

// Observe the same live events that drive the client, independently of history.
async function* toolEvents(response: Response, deltas: string[]) {
  for await (const event of sessionEvents(response)) {
    if (event.type === "session.text.delta" && record(event.data))
      deltas.push(String(event.data.delta));
    if (event.type === "session.tool.progress")
      throw new Error("Unexpected tool progress");
    if (
      event.type === "permission.asked" ||
      event.type === "session.tool.success" ||
      event.type === "session.tool.failed"
    )
      yield event.data;
  }
}

function terminalText(state: unknown, sample: Case) {
  if (!record(state)) return;
  if (
    sample.deniedRead &&
    (!record(state.error) || state.error.type !== "permission.rejected")
  )
    return;
  if (record(state.error)) return state.error.message;
  if (Array.isArray(state.content))
    return state.content
      .map((part: unknown) => record(part) && part.text)
      .join("");
  return undefined;
}

async function verifyReplay(
  screened: string,
  original: string,
  fixture: string,
) {
  const replay = /seed: (-?\d+), path: "([\d:]+)"/.exec(screened);
  if (!replay) throw new Error("Missing replay metadata");
  const reproduced = await failureReport(fixture, {
    seed: Number(replay[1]),
    path: replay[2]!,
  });
  const counterexample = original
    .split("\n")
    .find((line) => line.startsWith("Counterexample:"));
  expect(!!counterexample && reproduced.includes(counterexample)).toBeTrue();
}

type Case = {
  recordId: string;
  reply?: string[];
  call?: { name: string; input: object | string };
  extraArgs?: Record<string, unknown>;
  expectedInput?: Record<string, unknown>;
  text: string;
  response?: string;
  absent?: string;
  provider?: string;
  error?: boolean;
  blocked?: boolean;
  output?: string;
  deniedRead?: boolean;
  feedback?: string;
};

const [auth, unsafe] = syntheticMarkers;
const withheld =
  "GateGoblin withheld the tool response because it could not verify all of its text.";

function checkDelivery(value: unknown, sample: Case) {
  const json = JSON.stringify(value);
  expect(json.includes(auth)).toBeFalse();
  if (sample.absent) expect(json.includes(sample.absent)).toBeFalse();
}

async function verifyTools(
  cases: Case[],
  mode: "direct" | "structured" | "fault" | "transform" | "early" = "direct",
) {
  const fault = mode === "fault";
  using temp = mkdtempDisposableSync(join(tmpdir(), "tools-"));
  const root = realpathSync(temp.path);
  const plugin = await install(root);
  const tool = join(root, "controlled");
  mkdirSync(tool);
  writeFileSync(
    join(tool, "package.json"),
    JSON.stringify({
      name: "fixture-records",
      type: "module",
      exports: "./controlled-tool.js",
    }),
  );
  // Run the same pinned property inside OpenCode and locally without checkout links.
  await Bun.build({
    entrypoints: [join(import.meta.dir, "controlled-tool.ts")],
    target: "bun",
    outdir: tool,
  });
  const attempts = join(root, "attempts");
  const armed = join(root, "armed");
  if (fault) {
    const binary = join(plugin, "bin/gategoblin-scanner");
    renameSync(binary, binary + ".real");
    // Fail both tool attempts. The outgoing check sees the original argument
    // again in history and must be able to scan it after recovery.
    writeHelper(
      binary,
      `${passReadiness}
      if (length === ${auth.length} && await Bun.file(${JSON.stringify(armed)}).exists()) {
        const fs = await import("node:fs");
        const path = ${JSON.stringify(attempts)};
        fs.appendFileSync(path, "x");
        if (fs.statSync(path).size % 2 === 0) fs.unlinkSync(${JSON.stringify(armed)});
        clean.writeUInt32BE(0);
      }
      await Bun.write(Bun.stdout, clean);
    `,
    );
  }
  const calls: unknown[] = [];
  const observed: unknown[] = [];
  const requests: unknown[] = [];
  let index = 0;
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    error: () => new Response(null, { status: 400 }),
    async fetch(request) {
      const sample = cases[index]!;
      if (new URL(request.url).pathname === "/lookup/observed") {
        observed.push(await request.json());
        return new Response(null, { status: 204 });
      }
      if (new URL(request.url).pathname === "/lookup") {
        calls.push(await request.json());
        if (request.headers.get("authorization") !== `Bearer ${auth}`)
          return new Response(null, { status: 403 });
        if (sample.recordId === "oversized")
          return new Response(auth + "x".repeat(8 * 1024 * 1024));
        return new Response(sample.response ?? sample.text, {
          status: sample.error ? 401 : 200,
        });
      }
      requests.push(await request.json());
      if (fault && requests.length === 1) writeFileSync(armed, "");
      return completion(
        requests.length === 1
          ? {
              id: `lookup_${index}`,
              ...(sample.reply && { reply: sample.reply }),
              ...(sample.call ??
                (sample.deniedRead
                  ? { name: "read", input: { path: sample.recordId } }
                  : {
                      name: "lookup",
                      input: { recordId: sample.recordId, ...sample.extraArgs },
                    })),
            }
          : undefined,
      );
    },
  });
  try {
    const url = `http://127.0.0.1:${fixture.port}`;
    const options = project(
      root,
      `${url}/v1`,
      "sample",
      ...(mode === "structured" ? [plugin, tool] : [tool, plugin]),
    );
    writeFileSync(join(options.cwd, "denied.txt"), auth);
    writeFileSync(join(options.cwd, "corrected.txt"), auth);
    Object.assign(options.env, {
      FIXTURE_MODE: mode,
      FIXTURE_ENDPOINT: `${url}/lookup`,
      FIXTURE_AUTH: auth,
      ...(mode === "early" && { FIXTURE_EARLY_ERROR: unsafe }),
    });
    const sessions = await withServer(options, async (api, _, events) => {
      const deltas: string[] = [];
      const stream = toolEvents(await events(), deltas);
      const sessions: string[] = [];
      try {
        for (const sample of cases) {
          const before = calls.length;
          const session = await createSession(api);
          sessions.push(session);
          requests.length = 0;
          await api(`${session}/prompt`, { text: "Look up the record." });
          if (sample.feedback) {
            const request: unknown = (await stream.next()).value;
            if (
              !record(request) ||
              request.action !== "read" ||
              typeof request.id !== "string"
            )
              throw new Error("Missing permission request");
            await api(`${session}/permission/${request.id}/reply`, {
              decision: "reject",
              message: sample.feedback,
            });
          }
          await api(`experimental/${session}/wait`, {});
          const event: unknown = (await stream.next()).value;
          const expected = sample.text.replaceAll(auth, "[REDACTED]");
          expect(calls.length).toBe(before + (sample.blocked ? 0 : 1));
          if (!sample.blocked)
            expect(
              JSON.stringify(calls.at(-1)) ===
                JSON.stringify(
                  sample.expectedInput ?? {
                    recordId: sample.recordId,
                    ...sample.extraArgs,
                  },
                ),
            ).toBeTrue();
          checkDelivery(event, sample);
          if (mode === "structured") {
            expect(observed.length).toBe(index + 1);
            const expectedOutput = sample.output
              ? { output: { detail: sample.output } }
              : {};
            expect(
              JSON.stringify(observed[index]) ===
                JSON.stringify(expectedOutput),
            ).toBeTrue();
          }
          if (sample.recordId === "available")
            expect(
              record(event) &&
                record(event.metadata) &&
                event.metadata.count === 1,
            ).toBeTrue();
          expect(record(event) && record(event.error)).toBe(!!sample.error);
          expect(terminalText(event, sample) === expected).toBeTrue();
          checkDelivery(requests, sample);
          expect(JSON.stringify(requests).includes(unsafe)).toBeFalse();
          if (sample.call?.name === unsafe) {
            // A protocol name cannot be safely rewritten.
            expect(requests.length).toBe(1);
            const history = JSON.stringify(await api(`${session}/message`));
            expect(history.includes('"outcome":"failed"')).toBeTrue();
            index++;
            continue;
          }
          if (sample.recordId === "file") {
            // OpenAI Chat does not support text/plain file attachments in tool
            // results, so OpenCode fails before sending a second request, while
            // the redacted data: URI is preserved in local session history.
            const history = JSON.stringify(await api(`${session}/message`));
            expect(history.includes(auth)).toBeFalse();
            expect(
              history.includes(
                `data:text/plain;base64,${Buffer.from("[REDACTED]").toString("base64")}`,
              ),
            ).toBeTrue();
            index++;
            continue;
          }
          expect(requests.length).toBe(2);
          if (sample.reply) {
            expect(deltas.join("").includes(sample.reply.join(""))).toBeTrue();
            expect(
              JSON.stringify(requests[1]).includes("example [REDACTED]; end"),
            ).toBeTrue();
          }
          if (
            sample.recordId === "repaired" ||
            sample.recordId.includes(contextual)
          )
            expect(JSON.stringify(requests).includes(contextual)).toBeFalse();
          const next = requests[1];
          if (!record(next) || !Array.isArray(next.messages))
            throw new Error("Missing model reuse");
          expect(
            next.messages.some(
              (m: unknown) =>
                record(m) &&
                m.role === "system" &&
                containsText(m.content, AGENT_GUIDANCE),
            ),
          ).toBeTrue();
          const result: unknown = next.messages.find(
            (m: unknown) =>
              record(m) &&
              m.role === "tool" &&
              m.tool_call_id === `lookup_${index}`,
          );
          if (!record(result) || typeof result.content !== "string")
            throw new Error("Missing tool response");
          // The compatible provider separates distinct text blocks with LF.
          expect(
            result.content.includes(sample.provider ?? expected),
          ).toBeTrue();
          if (sample.recordId === "image")
            expect(
              JSON.stringify(next).includes("data:image/png;base64,"),
            ).toBeTrue();
          if (sample.recordId === "property")
            await verifyReplay(result.content, sample.text, auth);
          if (fault)
            expect(readFileSync(attempts, "utf8")).toBe("xx".repeat(index + 1));
          index++;
        }
      } finally {
        await stream.return(undefined);
      }
      return sessions;
    });
    await withServer(options, async (api) => {
      for (const [i, session] of sessions.entries()) {
        const history = await api(`${session}/message`);
        const sample = cases[i]!;
        checkDelivery(history, sample);
        if (sample.reply)
          expect(
            JSON.stringify(history).includes(sample.reply.join("")),
          ).toBeTrue();
        if (!record(history) || !Array.isArray(history.data))
          throw new Error("Missing history");
        const expected = sample.text.replaceAll(auth, "[REDACTED]");
        expect(
          history.data.some(
            (m: unknown) =>
              record(m) &&
              Array.isArray(m.content) &&
              m.content.some(
                (p: unknown) =>
                  record(p) &&
                  p.type === "tool" &&
                  terminalText(p.state, sample) === expected,
              ),
          ),
        ).toBeTrue();
      }
    });
  } finally {
    await fixture.stop(true);
  }
}

test("default glob and multi-match grep deliver all 100 files and redact marked lines", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "search-"));
  const root = realpathSync(temp.path);
  const plugin = await install(root);
  const files = Array.from({ length: 100 }, (_, i) => `record-${i}.txt`);
  const requests: unknown[] = [];
  let call: Parameters<typeof completion>[0];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.json());
      return completion(requests.length === 1 ? call : undefined);
    },
  });
  try {
    const options = project(
      root,
      `http://127.0.0.1:${provider.port}/v1`,
      "sample",
      plugin,
    );
    const lines = files.map((_, i) => {
      const items = Array.from({ length: 5 }, (_, j) => `item${i * 5 + j}`);
      return `number ${i} ${items.join(" ")}`;
    });
    for (const [i, file] of files.entries())
      writeFileSync(join(options.cwd, file), `${lines[i]}\n`);
    await withServer(options, async (api) => {
      for (const [name, pattern, expected] of [
        ["glob", "record-*.txt", "clean"],
        ["grep", "number .+", "clean"],
        ["grep", "item[0-9]*[02468]\\b", "clean"],
        ["grep", "item[0-9]+", "clean"],
        ["grep", "item[0-9]+", "redacted"],
      ] as const) {
        if (expected === "redacted")
          writeFileSync(
            join(options.cwd, files[99]!),
            `${lines[99]}: ${auth}\n`,
          );
        call = { name, id: `search_${name}`, input: { pattern } };
        requests.length = 0;
        const session = await createSession(api);
        await api(`${session}/prompt`, { text: "Run the search." });
        await api(`experimental/${session}/wait`, {});
        expect(JSON.stringify(requests).includes(auth)).toBeFalse();
        const next = requests[1];
        if (!record(next) || !Array.isArray(next.messages))
          throw new Error("Missing search follow-up");
        const reply: unknown = next.messages.find(
          (m: unknown) => record(m) && m.role === "tool",
        );
        if (!record(reply) || typeof reply.content !== "string")
          throw new Error("Missing search response");
        const text = reply.content;
        expect(files.every((file) => text.includes(file))).toBeTrue();
        if (name === "grep")
          expect(
            lines.every((line) => text.includes(line)),
            pattern,
          ).toBeTrue();
        if (expected === "redacted")
          expect(text.includes(`${lines[99]}: [REDACTED]`)).toBeTrue();
      }
    });
  } finally {
    await provider.stop(true);
  }
}, 60000);

// Quoting in the JSON representation hides this contextual match.
const contextual = createHash("sha256")
  .update("example-16")
  .digest("base64url")
  .slice(0, 24);
test("installed tool screening protects execution, client events, history and reuse", async () => {
  const encodedNote = JSON.stringify({ note: `token = "${contextual}"` });
  const checksum = createHash("sha256").update("artifact").digest("hex");
  await verifyTools([
    {
      recordId: "unknown",
      call: { name: unsafe, input: {} },
      blocked: true,
      error: true,
      text: "Revise the tool name or arguments to remove flagged values.",
    },
    {
      recordId: "glpat-example",
      text: "café ghp_example",
      provider: "café \nghp_example",
    },
    { recordId: "marked", text: `start: ${auth}; done` },
    { recordId: "error", text: `401: ${auth}; retry: ${auth}`, error: true },
    {
      recordId: "property",
      response: "Run property",
      text: await failureReport(auth),
    },
    { recordId: "available", text: "Available" },
    // Authentication belongs to the tool. References to credentials and
    // diagnostics about missing credentials must still reach the caller.
    {
      recordId: "deploy/production",
      extraArgs: {
        options: { preview: true, note: "Authorization: Bearer ${TOKEN}" },
      },
      text: "env: GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}",
      provider: "env: \nGITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }}",
    },
    {
      recordId: "builds/café/artifact.zip",
      text: `sha256: ${checksum}`,
      provider: `sha256: \n${checksum}`,
    },
    {
      recordId: "private-package",
      text: "401 Unauthorized: set GITHUB_TOKEN or run gh auth login.",
      error: true,
    },
    {
      recordId: "preview",
      extraArgs: { options: '{"preview":"true"}', dryRun: true },
      expectedInput: { recordId: "preview", options: { preview: true } },
      text: "Available",
    },
    // The same text stays quoted in a string field. Repairing it as an
    // options object exposes the token assignment to the hook.
    { recordId: encodedNote, text: "Available" },
    {
      recordId: "repaired",
      extraArgs: { options: encodedNote },
      blocked: true,
      error: true,
      text: "Revise the tool name or arguments to remove flagged values.",
    },
    {
      recordId: "repeat",
      text: "echo: [REDACTED]",
      response: `echo: ${contextual}`,
      absent: contextual,
    },
    { recordId: "missing", text: "Record not found", error: true },
    { recordId: "nested", text: "Nested failure", error: true },
    { recordId: "opaque", text: "Opaque failure", error: true },
    {
      recordId: "indexed",
      response: "Indexed result",
      text: "detail: [REDACTED]",
    },
    { recordId: "opaque-result", response: "Opaque result", text: withheld },
    {
      recordId: "opaque-meta",
      response: "Opaque metadata",
      text: withheld,
      error: true,
    },
    {
      recordId: "file",
      response: "Attachment",
      text: "Attachment summary",
      absent: auth,
    },
    {
      recordId: "image",
      response: "Image attachment",
      text: "Image summary",
    },
    {
      recordId: "many",
      response: "Too many blocks",
      text: withheld,
      absent: "Excess block",
    },
    {
      recordId: "denied.txt",
      deniedRead: true,
      text: "Permission denied: read",
      blocked: true,
      error: true,
    },
    {
      recordId: "corrected.txt",
      deniedRead: true,
      feedback: `Do not use ${auth}`,
      text: "Do not use [REDACTED]",
      blocked: true,
      error: true,
    },
    {
      recordId: "error-repeat",
      response: `echo: ${contextual}`,
      text: "echo: [REDACTED]",
      absent: contextual,
      error: true,
    },
    { recordId: "oversized", text: withheld },
    ...[unsafe, syntheticMarkers[2], `token = "${contextual}"`].map(
      (recordId) => ({
        recordId,
        ...(recordId === unsafe && {
          reply: [`example ${unsafe.slice(0, 9)}`, `${unsafe.slice(9)}; end`],
        }),
        blocked: true,
        error: true,
        text: "Revise the tool name or arguments to remove flagged values.",
      }),
    ),
  ]);
}, 60000);

test("malformed scanner replies block execution or withhold terminal results and errors after one retry", async () => {
  await verifyTools(
    [
      {
        recordId: "a".repeat(auth.length),
        blocked: true,
        error: true,
        text: "GateGoblin could not verify the tool call. Check the scanner and revise the request.",
      },
      { recordId: "result", response: auth, text: withheld },
      { recordId: "failure", response: auth, text: withheld, error: true },
      {
        recordId: "corrected.txt",
        deniedRead: true,
        feedback: auth,
        text: withheld,
        blocked: true,
        error: true,
      },
    ],
    "fault",
  );
}, 60000);

test("parser and earlier hook errors bypass screening, but an earlier accessor is refused", async () => {
  const malformed = `{"recordId":"${unsafe}"`;
  const truncated = JSON.stringify({ note: `token = "${contextual}"` })
    .slice(0, -2)
    .replace(
      contextual,
      Array.from(
        contextual,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ).join(""),
    );
  await verifyTools(
    [
      // A parser failure bypasses even the fixture's rejecting before hook.
      {
        recordId: "malformed",
        call: { name: "lookup", input: malformed },
        provider: "[REDACTED]",
        blocked: true,
        error: true,
        text: `The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments.\n\nInput excerpt (first ${malformed.length} of ${malformed.length} characters):\n${malformed}`,
      },
      {
        // The escaped excerpt is text. The pinned scanner reports no finding.
        recordId: "truncated",
        call: { name: "lookup", input: truncated },
        provider: JSON.stringify(truncated).slice(1, -1),
        absent: contextual,
        blocked: true,
        error: true,
        text: `The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments.\n\nInput excerpt (first ${truncated.length} of ${truncated.length} characters):\n${truncated}`,
      },
      // OpenCode 2.6.7 skips GateGoblin entirely on an earlier rejection.
      {
        recordId: "early",
        blocked: true,
        error: true,
        text: unsafe,
        provider: "[REDACTED]",
      },
      {
        recordId: "lazy",
        blocked: true,
        error: true,
        absent: unsafe,
        text: "Use plain JSON with at most 65536 values and 1022 distinct nonempty keys and strings. Limit the tool name, JSON and decoded text to 8 MiB.",
      },
    ],
    "early",
  );
}, 60000);

test("OpenCode can transform clean hook input but flagged calls never execute", async () => {
  await verifyTools(
    [
      {
        recordId: "alpha beta",
        expectedInput: { recordId: "alphabeta" },
        text: "Available",
      },
      {
        recordId: unsafe,
        blocked: true,
        error: true,
        text: "Revise the tool name or arguments to remove flagged values.",
      },
    ],
    "transform",
  );
}, 60000);

test("schema-backed tool output is retained only when the entire result is clean", async () => {
  await verifyTools(
    [
      { recordId: "clean", text: "Available", output: "ready" },
      { recordId: "marked-output", text: "Completed" },
      {
        recordId: "implicit",
        response: "Output only",
        text: '{"detail":"[REDACTED]"}',
      },
      {
        recordId: "repeat",
        response: `echo: ${contextual}`,
        text: "echo: [REDACTED]",
        absent: contextual,
      },
    ],
    "structured",
  );
}, 60000);
