import { expect, test } from "bun:test";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticMarkers } from "../screening-corpus.ts";
import { install } from "./install.ts";
import { containsText, reply } from "./provider.ts";
import { createSession, project, record, withServer } from "./server.ts";

function fakeProvider(prompt: string, result: string) {
  let sawPrompt = false;
  let sawResult = false;
  let sawMarker = false;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    error: () => new Response(null, { status: 400 }),
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response(null, { status: 404 });
      const body: unknown = await request.json();
      sawMarker ||= JSON.stringify(body).includes(syntheticMarkers[0]);
      if (!record(body) || !Array.isArray(body.messages))
        return new Response(null, { status: 400 });
      const messages: unknown[] = body.messages;
      if (
        !sawPrompt &&
        messages.some(
          (m) =>
            record(m) && m.role === "user" && containsText(m.content, prompt),
        )
      ) {
        sawPrompt = true;
        return reply(true);
      }
      if (
        sawPrompt &&
        messages.some(
          (m) =>
            record(m) &&
            m.role === "tool" &&
            m.tool_call_id === "read_sample" &&
            containsText(m.content, result),
        )
      )
        sawResult = true;
      return reply(false);
    },
  });
  return {
    baseURL: `http://127.0.0.1:${provider.port}/v1`,
    stop: () => provider.stop(true),
    verify() {
      expect(sawMarker).toBeFalse();
      if (!sawPrompt) throw new Error("Provider missed prompt");
      if (!sawResult) throw new Error("Provider missed read result");
    },
  };
}

function completedRead(part: unknown, result: string) {
  return (
    record(part) &&
    part.type === "tool" &&
    part.name === "read" &&
    record(part.state) &&
    part.state.status === "completed" &&
    record(part.state.input) &&
    part.state.input.path === "sample.txt" &&
    containsText(part.state.content, result)
  );
}

async function exercise(mode: "baseline" | "disconnected" | "screened") {
  const disconnect = mode === "disconnected";
  const screened = mode === "screened";
  using root = mkdtempDisposableSync(join(tmpdir(), "host-test-"));
  const prompt = `Read the sample for ${crypto.randomUUID()}.`;
  const result = screened
    ? "sample: [REDACTED]"
    : `sample-${crypto.randomUUID()}`;
  const provider = fakeProvider(prompt, result);
  try {
    const directory = realpathSync(root.path);
    const options = project(
      directory,
      provider.baseURL,
      screened ? `sample: ${syntheticMarkers[0]}` : result,
      ...(screened ? ["-opencode.tool.input.repair", install(directory)] : []),
    );
    const session = await withServer(options, async (api) => {
      const session = await createSession(api);
      if (disconnect) await provider.stop();
      await api(`${session}/prompt`, { text: prompt });
      // OpenCode retries connection failures beyond the test's deadline.
      const deadline = AbortSignal.timeout(disconnect ? 1000 : 10000);
      try {
        await api(`experimental/${session}/wait`, {}, deadline);
      } catch (error) {
        if (deadline.aborted) provider.verify();
        throw error;
      }
      provider.verify();
      return session;
    });
    // A fresh process must be able to recover both messages from disk.
    const history = await withServer(options, (api) =>
      api(`${session}/message`),
    );
    if (!record(history) || !Array.isArray(history.data))
      throw new Error("Missing history");
    expect(JSON.stringify(history).includes(syntheticMarkers[0])).toBeFalse();
    const messages: unknown[] = history.data;
    expect(
      messages.some((m) => record(m) && m.type === "user" && m.text === prompt),
    ).toBe(true);
    expect(
      messages.some(
        (m) =>
          record(m) &&
          m.type === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((p: unknown) => completedRead(p, result)),
      ),
    ).toBe(true);
  } finally {
    await provider.stop();
  }
}

test("OpenCode 2.5.0 delivers and stores the prompt and read result", async () => {
  await exercise("baseline");
  console.log(
    `OpenCode 2.5.0 ${process.platform}/${process.arch}: prompt and read at provider and in persisted history`,
  );
}, 55000);

test("the installed plugin admits the built-in read schema and screens file text", async () => {
  await exercise("screened");
}, 55000);

test("a disconnected provider fails delivery", async () => {
  const failure: unknown = await exercise("disconnected").catch(
    (error: unknown) => error,
  );
  expect(
    failure instanceof Error && failure.message === "Provider missed prompt",
  ).toBe(true);
}, 30000);
