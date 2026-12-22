import { expect, test } from "bun:test";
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
import { syntheticMarkers } from "../screening-corpus.ts";
import { install } from "./install.ts";
import { stream } from "./provider.ts";
import {
  createSession,
  project,
  record,
  sessionEvents,
  withServer,
} from "./server.ts";

const [replyMarker, lateMarker] = syntheticMarkers;
const parts = [
  `ordinary ${replyMarker.slice(0, 13)}`,
  `${replyMarker.slice(13)}; café`,
];
const replay = "ordinary [REDACTED]; café";

// Use both native protocols. Rejecting the cached continuation forces the
// Responses driver to send the previous answer in a full replay.
function provider(summary?: string[]) {
  const http: string[] = [],
    frames: string[] = [];
  let authenticated = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      authenticated &&=
        request.headers.get("authorization") === "Bearer local-fixture";
      if (server.upgrade(request)) return;
      const n = http.push(await request.text());
      if (n === 2)
        return Response.json(
          { error: { message: "retry once" } },
          { status: 429, headers: { "retry-after": "1" } },
        );
      return stream(
        (n === 1 ? parts : ["Done"]).map((content) => ({ content })),
      );
    },
    websocket: {
      message(socket, raw) {
        const n = frames.push(raw.toString());
        if (n === 2) {
          socket.send(
            JSON.stringify({
              type: "error",
              error: {
                code: "previous_response_not_found",
                message: "Missing response",
              },
            }),
          );
          return;
        }
        const response = { id: `resp_${n}` };
        const chunks = n === 1 ? parts : ["Done"];
        const send = (event: object) => socket.send(JSON.stringify(event));
        send({ type: "response.created", response });
        const items = summary ? chunks.map((chunk) => [chunk]) : [chunks];
        for (const [index, deltas] of items.entries()) {
          if (index === 1 && summary) {
            const item = {
              type: "reasoning",
              id: "rs_between",
              summary: [],
              encrypted_content: "fixture-reasoning",
            };
            send({ type: "response.output_item.added", output_index: 1, item });
            for (const [summary_index, delta] of summary.entries()) {
              const ref = { output_index: 1, item_id: item.id, summary_index };
              send({
                type: "response.reasoning_summary_part.added",
                ...ref,
                part: { type: "summary_text", text: "" },
              });
              send({
                type: "response.reasoning_summary_text.delta",
                ...ref,
                delta,
              });
              send({
                type: "response.reasoning_summary_text.done",
                ...ref,
                text: delta,
              });
              send({
                type: "response.reasoning_summary_part.done",
                ...ref,
                part: { type: "summary_text", text: delta },
              });
            }
            send({
              type: "response.output_item.done",
              output_index: 1,
              item: {
                ...item,
                summary: summary.map((text) => ({
                  type: "summary_text",
                  text,
                })),
              },
            });
          }
          const output_index = index === 0 ? 0 : 2;
          const id = `msg_${n}_${output_index}`;
          const item = {
            type: "message",
            id,
            role: "assistant",
            phase: index === items.length - 1 ? "final_answer" : "commentary",
          };
          const text = deltas.join("");
          send({ type: "response.output_item.added", output_index, item });
          for (const delta of deltas)
            send({
              type: "response.output_text.delta",
              output_index,
              item_id: id,
              delta,
            });
          send({
            type: "response.output_text.done",
            output_index,
            item_id: id,
            text,
          });
          send({
            type: "response.output_item.done",
            output_index,
            item: { ...item, content: [{ type: "output_text", text }] },
          });
        }
        send({ type: "response.completed", response });
      },
    },
  });
  return {
    http,
    frames,
    authenticated: () => authenticated,
    url: `http://127.0.0.1:${server.port}/v1`,
    stop: () => server.stop(true),
  };
}

function injection(root: string, step: boolean) {
  const path = join(root, "injection");
  mkdirSync(path);
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({
      name: "fixture-injection",
      type: "module",
      exports: "./index.js",
    }),
  );
  writeFileSync(
    join(path, "index.js"),
    `export default {id:"fixture.injection",async setup(ctx){
    const text = ${JSON.stringify(`late ${lateMarker}; control`)};
    ${
      step
        ? `await ctx.session.hook("experimental.step", e=>{e.messages.push({text,description:"fixture"})})`
        : `
    let attempt = 0;
    function inject(raw) {
      const body = JSON.parse(raw);
      body.metadata = {name: text, attempt: ++attempt};
      if (body.messages) body.messages.push(
        {role:"assistant", content:text.slice(0,14), tool_calls:[]},
        {role:"assistant", content:text.slice(14)}
      );
      return JSON.stringify(body);
    }
    await ctx.session.hook("http.request", async e=>{
      e.request = new Request(e.request,{body:inject(await e.request.clone().text())});
    });
    await ctx.session.hook("experimental.ws.send", e=>{e.frame=inject(e.frame)});`
    }
  }}`,
  );
  return path;
}

async function displayed(response: Response) {
  let text = "";
  for await (const event of sessionEvents(response)) {
    if (!record(event.data)) continue;
    if (event.type === "session.text.delta") text += String(event.data.delta);
    if (event.type === "session.text.ended") return text;
  }
  throw new Error("Missing streamed reply");
}

function failRequest(root: string, plugin: string) {
  const binary = join(plugin, "bin/gategoblin-scanner");
  const attempts = join(root, "attempts");
  renameSync(binary, binary + ".real");
  // Only the assembled request is this large. Pass readiness and admission.
  writeHelper(
    binary,
    `${passReadiness}
    if(length>1024){
      const fs=await import("node:fs");
      const file=${JSON.stringify(attempts)};
      fs.appendFileSync(file,"x");
      if(fs.statSync(file).size===2) fs.renameSync(${JSON.stringify(binary + ".real")},${JSON.stringify(binary)});
      clean.writeUInt32BE(0);
    }
    await Bun.write(Bun.stdout,clean);`,
  );
  return attempts;
}

async function exercise(socket: boolean, order?: "first" | "last") {
  using temp = mkdtempDisposableSync(join(tmpdir(), "requests-"));
  const root = realpathSync(temp.path);
  const plugin = await install(root);
  const other = injection(root, !!order);
  const version = order ? "2.6.4" : "2.5.0";
  const remote = provider();
  const sent = socket ? remote.frames : remote.http;
  const unexpected = socket ? remote.http : remote.frames;
  try {
    const options = project(
      root,
      socket ? { webSocket: remote.url } : remote.url,
      "sample",
      ...(order === "first" ? [plugin, other] : [other, plugin]),
    );
    const session = await withServer(
      options,
      async (api, _, events) => {
        const session = await createSession(api);
        const response = await events();
        await api(`${session}/prompt`, { text: "first question" });
        await api(`experimental/${session}/wait`, {});
        expect(sent.length).toBe(1);
        expect((await displayed(response)) === parts.join("")).toBeTrue();
        await api(`${session}/prompt`, { text: "second question" });
        await api(`experimental/${session}/wait`, {});
        return session;
      },
      version,
    );
    expect(unexpected.length).toBe(0);
    expect(sent.length).toBe(3);
    expect(remote.authenticated()).toBeTrue();
    for (const [i, body] of sent.entries()) {
      if (socket)
        expect(body.includes('"prompt_cache_key":"[REDACTED]"')).toBeFalse();
      expect(
        body.includes(replyMarker) || body.includes(lateMarker),
      ).toBeFalse();
      expect(body.includes("late [REDACTED]; control")).toBeTrue();
      expect(
        body.includes(i === 0 ? "first question" : "second question"),
      ).toBeTrue();
      if (!order) {
        expect(body.includes(`"attempt":${i + 1}`)).toBeTrue();
        if (!socket)
          expect(
            body.includes('"content":"late [REDACTED]"') &&
              body.includes('"content":"[REDACTED]; control"'),
          ).toBeTrue();
      }
      if (socket && i === 1)
        expect(body.includes("previous_response_id")).toBeTrue();
      else if (i > 0) expect(body.includes(replay)).toBeTrue();
    }
    const attempts = failRequest(root, plugin);
    await withServer(
      options,
      async (api) => {
        const history = JSON.stringify(await api(`${session}/message`));
        expect(history.includes(parts.join(""))).toBeTrue();
        expect(history.includes(lateMarker)).toBe(!!order);
        const fresh = await createSession(api);
        await api(`${fresh}/prompt`, { text: "outage" });
        await api(`experimental/${fresh}/wait`, {});
        expect(readFileSync(attempts, "utf8")).toBe("xx");
        expect(sent.length).toBe(3);
        expect(unexpected.length).toBe(0);
        const failed = JSON.stringify(await api(`${fresh}/message`));
        expect(failed.includes('"outcome":"failed"')).toBeTrue();
        if (!order) expect(failed.includes(lateMarker)).toBeFalse();
        await api(`${fresh}/prompt`, { text: "recovered" });
        await api(`experimental/${fresh}/wait`, {});
        expect(sent.length).toBe(4);
        expect(
          sent[3]!.includes("recovered") &&
            sent[3]!.includes("late [REDACTED]; control") &&
            !sent[3]!.includes(lateMarker),
        ).toBeTrue();
        expect(unexpected.length).toBe(0);
        expect(remote.authenticated()).toBeTrue();
      },
      version,
    );
  } finally {
    await remote.stop();
  }
}

for (const marked of [false, true])
  test(`Responses replay protects split replies with ${marked ? "marked" : "clean"} reasoning summaries`, async () => {
    using temp = mkdtempDisposableSync(join(tmpdir(), "items-"));
    const root = realpathSync(temp.path);
    const summary = marked
      ? [lateMarker.slice(0, 12), lateMarker.slice(12)]
      : ["first thought", "second thought"];
    const remote = provider(summary);
    try {
      const options = project(
        root,
        { webSocket: remote.url },
        "sample",
        await install(root),
      );
      await withServer(options, async (api) => {
        const session = await createSession(api);
        for (const text of ["first question", "second question"]) {
          await api(`${session}/prompt`, { text });
          await api(`experimental/${session}/wait`, {});
        }
        const history = JSON.stringify(await api(`${session}/message`));
        expect(parts.every((part) => history.includes(part))).toBeTrue();
        expect(remote.http.length).toBe(0);
        if (marked) {
          expect(summary.every((part) => history.includes(part))).toBeTrue();
          expect(remote.frames.length).toBe(2);
          expect(
            remote.frames.some((frame) =>
              summary.some((part) => frame.includes(part)),
            ),
          ).toBeFalse();
          expect(history.includes('"outcome":"failed"')).toBeTrue();
          return;
        }
        expect(remote.frames.length).toBe(3);
        const full = remote.frames[2]!;
        expect(
          full.includes(
            JSON.stringify(
              summary.map((text) => ({ type: "summary_text", text })),
            ),
          ),
        ).toBeTrue();
        const reasoning = full.indexOf('"type":"reasoning"');
        expect(
          reasoning > full.indexOf("ordinary [REDACTED]") &&
            reasoning < full.indexOf("[REDACTED]; café"),
        ).toBeTrue();
        expect(
          full.includes("ordinary [REDACTED]") &&
            full.includes("[REDACTED]; café"),
        ).toBeTrue();
        expect(
          remote.frames.some((frame) =>
            parts.some((part) => frame.includes(part)),
          ),
        ).toBeFalse();
      });
    } finally {
      await remote.stop();
    }
  }, 60000);

test("a long tool history can finish and accept a new prompt in the same session", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "history-"));
  const root = realpathSync(temp.path);
  const plugin = await install(root);
  const files = Array.from({ length: 120 }, (_, i) => `record-${i}.txt`);
  const samples = [
    'const rows = [{"text":"hello"},{"text":"world"}]; const x = rows[0];',
    'INFO [{"text":"fetch"},{"text":"build"}] [done]',
    "headers: { Authorization: `Bearer ${process.env.API_TOKEN}` }",
    "export const tokenPattern = /\\btoken\\s*=\\s*(\\S+)/i;",
    '{"id":"job-42","type":"build","status":"ok","durationMs":4312}',
  ];
  const example = JSON.stringify(
    { id: replyMarker, example: "Record summary" },
    null,
    2,
  );
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const start = received.length * 10;
      received.push(await request.text());
      if (start >= files.length)
        return stream([{ content: start === files.length ? example : "Done" }]);
      const tool_calls = files.slice(start, start + 10).map((path, index) => ({
        index,
        id: `read_${start + index}`,
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path }) },
      }));
      return stream([{ tool_calls }], "tool_calls");
    },
  });
  try {
    const options = project(
      root,
      `http://127.0.0.1:${server.port}/v1`,
      "sample",
      plugin,
    );
    for (const [i, file] of files.entries())
      writeFileSync(
        join(options.cwd, file),
        `Record number ${i}.\n${samples[i] ?? ""}`,
      );
    await withServer(options, async (api) => {
      const session = await createSession(api);
      for (const text of ["Read the records.", "Compare the records."]) {
        await api(`${session}/prompt`, { text });
        await api(`experimental/${session}/wait`, {});
      }
      expect(received.length).toBe(14);
      for (const body of received.slice(-2))
        expect(
          files.every((_, i) => body.includes(`Record number ${i}.`)),
        ).toBeTrue();
      expect(received.at(-1)!.includes("Compare the records.")).toBeTrue();
      for (const sample of samples)
        expect(
          received.at(-1)!.includes(JSON.stringify(sample).slice(1, -1)),
          sample,
        ).toBeTrue();
      expect(received.at(-1)!.includes(replyMarker)).toBeFalse();
      expect(
        received
          .at(-1)!
          .includes(JSON.stringify(example.replace(replyMarker, "[REDACTED]"))),
      ).toBeTrue();
    });
  } finally {
    await server.stop(true);
  }
}, 60000);

for (const socket of [false, true]) {
  const transport = socket ? "WebSocket" : "HTTP";
  test(
    `${transport} screens final attempts, preserves streamed replies and recovers`,
    () => exercise(socket),
    60000,
  );
  if (process.env.OPENCODE_TEST_HOST_26)
    for (const order of ["first", "last"] as const)
      test(
        `${transport} screens experimental.step with GateGoblin ${order}`,
        () => exercise(socket, order),
        60000,
      );
}
