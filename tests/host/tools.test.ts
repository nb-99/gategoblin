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
import { passReadiness, writeHelper } from "../scanner-fixture.ts";
import { failureReport } from "../property-failure.ts";
import { syntheticMarkers } from "../screening-corpus.ts";
import { install } from "./install.ts";
import { completion } from "./provider.ts";
import { createSession, project, record, withServer } from "./server.ts";

// Observe the same live events that drive the client, independently of history.
async function* toolEvents(response: Response) {
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(
    new TextDecoderStream(),
  )) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const event: unknown = JSON.parse(line.slice(6));
      if (!record(event)) continue;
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
  extraArgs?: Record<string, unknown>;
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
  mode:
    | "direct"
    | "structured"
    | "fault"
    | "transform"
    | "repair"
    | "ast"
    | "early" = "direct",
) {
  const fault = mode === "fault";
  using temp = mkdtempDisposableSync(join(tmpdir(), "tools-"));
  const root = realpathSync(temp.path);
  const plugin = install(root);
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
  if (fault) {
    const binary = join(plugin, "bin/gategoblin-scanner");
    renameSync(binary, binary + ".real");
    // Only the target argument, reassembled result or error has this length.
    writeHelper(
      binary,
      `${passReadiness}
      if (length === ${auth.length}) {
        const fs = await import("node:fs");
        fs.appendFileSync(${JSON.stringify(attempts)}, "x");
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
      return completion(
        requests.length === 1
          ? {
              name: sample.deniedRead ? "read" : "lookup",
              id: `lookup_${index}`,
              input: sample.deniedRead
                ? { path: sample.recordId }
                : { recordId: sample.recordId, ...sample.extraArgs },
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
      ...(mode === "repair" ? [] : ["-opencode.tool.input.repair"]),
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
      const stream = toolEvents(await events());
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
                JSON.stringify({
                  recordId: sample.recordId,
                  ...sample.extraArgs,
                }),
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
          expect(requests.length).toBe(2);
          checkDelivery(requests, sample);
          const next = requests[1];
          if (!record(next) || !Array.isArray(next.messages))
            throw new Error("Missing model reuse");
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

// Quoting in the JSON representation hides this contextual match.
const contextual = createHash("sha256")
  .update("example-16")
  .digest("base64url")
  .slice(0, 24);
test("installed tool screening protects execution, client events, history and reuse", async () => {
  await verifyTools([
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
    {
      recordId: "preview",
      extraArgs: { options: { preview: true }, steps: [{ preview: true }] },
      text: "Available",
    },
    ...[
      { dryRun: true },
      { options: { dryRun: true } },
      { steps: [{ preview: true }, { preview: false, dryRun: true }] },
    ].map((extraArgs) => ({
      recordId: "preview",
      extraArgs,
      blocked: true,
      error: true,
      text: "Use a tool that declares all requested arguments. Do not drop safety options.",
    })),
    {
      recordId: "repeat",
      text: "echo: [REDACTED]",
      response: `echo: ${contextual}`,
      absent: contextual,
    },
    { recordId: "missing", text: "Record not found", error: true },
    { recordId: "nested", text: "Nested failure", error: true },
    { recordId: "opaque", text: "Opaque failure", error: true },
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
      text: withheld,
      absent: "Attachment summary",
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
        blocked: true,
        error: true,
        text: "Revise the tool arguments to remove flagged values.",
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
        text: "GateGoblin could not verify the tool arguments. Check the scanner and revise the request.",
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

test("an earlier hook rejection bypasses screening on OpenCode 2.5.0", async () => {
  // Unsupported host path: the synthetic error reaches the client, provider
  // and history even though GateGoblin is last and the tool never runs.
  await verifyTools(
    [{ recordId: "early", blocked: true, error: true, text: unsafe }],
    "early",
  );
}, 60000);

test("a JSON Schema ast extension cannot hide an undeclared dry-run flag", async () => {
  await verifyTools(
    [
      {
        recordId: "preview",
        extraArgs: { dryRun: true },
        blocked: true,
        error: true,
        text: "GateGoblin cannot verify this tool's input schema.",
      },
    ],
    "ast",
  );
}, 60000);

test("built-in input repair cannot silently remove a dry-run flag", async () => {
  await verifyTools(
    [
      {
        recordId: "preview",
        extraArgs: { dryRun: true },
        blocked: true,
        error: true,
        text: "GateGoblin requires disabling opencode.tool.input.repair before tool execution.",
      },
    ],
    "repair",
  );
}, 60000);

test("a transforming schema cannot assemble a flagged ID after screening", async () => {
  await verifyTools(
    [
      {
        recordId: unsafe.slice(0, 2) + " " + unsafe.slice(2),
        blocked: true,
        error: true,
        text: "GateGoblin cannot verify this tool's input schema.",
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
