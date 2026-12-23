import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_GUIDANCE } from "../../src/adapters/opencode/server.ts";
import { install } from "./install.ts";
import { responseEvents, stream } from "./provider.ts";
import { createSession, project, record, withServer } from "./server.ts";

const labels = [
  "title",
  "reply",
  "session",
  "compact",
  "summary",
  "reminder",
  "nested",
  "handoff",
  "stateless",
] as const;
type Label = (typeof labels)[number];
function marker(label: Label) {
  return (
    "ghp_" +
    createHash("sha256").update(`fixture:${label}`).digest("hex").slice(0, 36)
  );
}
const sample = (label: Label, value = marker(label)) =>
  `release-${label} ${value}; café`;
const screened = (label: Label) => sample(label, "[REDACTED]");

// Add text after admission. The two headers independently identify the
// session model and HTTP hooks, even when the primary turn uses a socket.
function fixture(root: string) {
  const path = join(root, "auxiliary");
  mkdirSync(path);
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({
      name: "fixture-auxiliary",
      type: "module",
      exports: "./index.js",
    }),
  );
  writeFileSync(
    join(path, "index.js"),
    `export default {id:"fixture.auxiliary", async setup(ctx){
    const text = ${JSON.stringify(Object.fromEntries(labels.map((label) => [label, sample(label)])))};
    const hook = (name, fn) => ctx.session.hook(name, fn);
    let compacted, nested;
    await hook("model.request", e => { e.headers["x-model-kind"] = e.kind });
    await hook("http.request", e => { e.request.headers.set("x-http-kind", e.kind) });
    await hook("title", e => { e.system.push({type:"text", text:text.title}) });
    await hook("generate", e => { e.system.push({type:"text", text:"Transient request"}) });
    await hook("compaction", e => {
      compacted = e.sessionID;
      e.system.push({type:"text", text:text.compact});
    });
    await hook("experimental.step", e => {
      if (e.sessionID !== compacted) return;
      compacted = undefined;
      e.messages.push({text:text.reminder,description:"Release reminder"});
    });
    await hook("prompt", async e => {
      if (e.prompt.text === "Check artifacts") nested = e.sessionID;
      if (e.prompt.text !== "Resume release") return;
      const result = await ctx.experimental.generate.text({
        model:{providerID:"fixture",id:"chat"}, prompt:text.stateless
      });
      e.prompt.text += ": " + result.text;
    });
    await hook("context", e => {
      if (e.sessionID === nested) e.system.push({type:"text", text:text.nested});
    });
  }}`,
  );
  return path;
}

async function exercise(socket: boolean) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "auxiliary-"));
  const root = realpathSync(temp.path);
  const calls: {
    kind: string | null;
    body: string;
    transport: string;
    responseId: string;
  }[] = [];
  let hooksAgree = true;
  function answer(body: string, transport: string, kind: string | null) {
    calls.push({
      body,
      transport,
      kind,
      responseId: `resp_${calls.length + 1}`,
    });
    if (kind === "title") return "Release plan";
    if (kind === "generate") return "Session result";
    if (kind === "compaction") return `## Objective\n- ${sample("summary")}`;
    if (kind === null) return "Stateless result";
    if (body.includes("release-handoff ")) return "Artifacts verified";
    if (body.includes("Check artifacts")) return sample("handoff");
    if (
      body.includes("Plan release") &&
      !body.includes("<conversation-checkpoint>")
    )
      return sample("reply");
    return "Done";
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      if (server.upgrade(request)) return;
      const kind = request.headers.get("x-http-kind");
      hooksAgree &&= request.headers.get("x-model-kind") === kind;
      const text = answer(
        await request.text(),
        new URL(request.url).pathname,
        kind,
      );
      if (!socket) return stream([{ content: text }]);
      return new Response(
        responseEvents(text, calls.length)
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    websocket: {
      message(ws, raw) {
        const text = answer(raw.toString(), "ws", "primary");
        for (const event of responseEvents(text, calls.length))
          ws.send(JSON.stringify(event));
      },
    },
  });
  try {
    const url = `http://127.0.0.1:${server.port}/v1`;
    const options = project(
      root,
      socket ? { webSocket: url } : url,
      "unused",
      fixture(root),
      await install(root),
    );
    await withServer(options, async (api) => {
      const session = await createSession(api, { title: null });
      const wait = (path: string) => api(`experimental/${path}/wait`, {});
      await api(`${session}/prompt`, { text: "Plan release" });
      await wait(session);
      const generated = await api(`${session}/generate`, {
        prompt: sample("session"),
      });
      expect(
        record(generated) &&
          record(generated.data) &&
          generated.data.text === "Session result",
      ).toBeTrue();
      await api(`${session}/compact`, { delivery: "steer" });
      await wait(session);
      const history = await api(`${session}/message`);
      expect(
        record(history) &&
          Array.isArray(history.data) &&
          history.data.some(
            (m: unknown) =>
              record(m) &&
              m.type === "compaction" &&
              JSON.stringify(m).includes(sample("summary")),
          ),
      ).toBeTrue();
      await api(`${session}/prompt`, { text: "Resume release" });
      await wait(session);
      const child = await createSession(api, {
        title: "Child",
        parent: session,
      });
      const nested = await createSession(api, {
        title: "Nested",
        parent: child,
      });
      await api(`${nested}/prompt`, { text: "Check artifacts" });
      await wait(nested);
      await wait(child);
      await wait(session);
      const info = await api(session);
      expect(
        record(info) && record(info.data) && info.data.title === "Release plan",
      ).toBeTrue();
      expect(
        JSON.stringify(await api(`${nested}/message`)).includes(
          sample("handoff"),
        ),
      ).toBeTrue();
      expect(
        JSON.stringify(await api(`${child}/message`)).includes(
          "Artifacts verified",
        ),
      ).toBeTrue();
    });
  } finally {
    await server.stop(true);
  }
  const path = socket ? "/v1/responses" : "/v1/chat/completions";
  const guidance = JSON.stringify(AGENT_GUIDANCE).slice(1, -1);
  expect(hooksAgree).toBeTrue();
  function only(kind: string | null) {
    const matches = calls.filter((c) => c.kind === kind);
    expect(matches.length).toBe(1);
    const call = matches[0]!;
    expect(call.transport).toBe(path);
    return call.body;
  }
  const title = only("title");
  expect(
    title.includes("Plan release") && title.includes(screened("title")),
  ).toBeTrue();
  expect(title.includes(guidance)).toBeFalse();
  const generate = only("generate");
  expect(generate.includes("Transient request")).toBeTrue();
  expect(
    generate.includes(screened("session")) &&
      generate.includes(screened("reply")),
  ).toBeTrue();
  expect(generate.includes(guidance)).toBeFalse();
  const compact = only("compaction");
  expect(
    compact.includes(screened("compact")) &&
      compact.includes(screened("reply")),
  ).toBeTrue();
  expect(compact.includes(guidance)).toBeFalse();
  const turns = calls.filter((c) => c.kind === "primary");
  // The nested reply wakes its parent, whose reply wakes the original session.
  expect(turns.map((c) => c.transport)).toEqual(
    Array<string>(5).fill(socket ? "ws" : path),
  );
  const priorRootResponse = turns[1]!.responseId;
  expect(
    turns.map((turn) => {
      if (turn.body.includes(guidance)) return "guidance";
      const parsed: unknown = JSON.parse(turn.body);
      return record(parsed) && parsed.previous_response_id === priorRootResponse
        ? "continued"
        : "missing";
    }),
  ).toEqual([
    "guidance",
    "guidance",
    "guidance",
    "guidance",
    socket ? "continued" : "guidance",
  ]);
  const resumed = turns[1]!.body;
  expect(
    resumed.includes("Resume release: Stateless result") &&
      resumed.includes("<conversation-checkpoint>"),
  ).toBeTrue();
  expect(resumed.includes(screened("summary"))).toBeTrue();
  expect(resumed.includes(screened("reminder"))).toBeTrue();
  expect(
    turns[2]!.body.includes("Check artifacts") &&
      turns[2]!.body.includes(screened("nested")),
  ).toBeTrue();
  expect(turns[3]!.body.includes(screened("handoff"))).toBeTrue();
  // Characterize the unsupported route with a synthetic value on loopback only.
  const stateless = only(null);
  expect(stateless.includes(sample("stateless"))).toBeTrue();
  expect(stateless.includes("Transient request")).toBeFalse();
  expect(stateless.includes(guidance)).toBeFalse();
  for (const call of calls) {
    const exposed = labels.filter((label) => call.body.includes(marker(label)));
    expect(exposed).toEqual(call.kind === null ? ["stateless"] : []);
  }
}

for (const socket of [false, true])
  test(
    `OpenCode 2.6.7 ${socket ? "Responses" : "Chat"} screens session calls but not stateless generation`,
    () => exercise(socket),
    60000,
  );
