import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { containsText, reply } from "./provider.ts";
import {
  assertScannerStopped,
  createSession,
  project,
  record,
  scannerPid,
  withServer,
} from "./server.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function verifyLayout(plugin: string) {
  assert(
    isAbsolute(plugin),
    `Expected an absolute package path, got ${plugin}`,
  );
  for (const relative of [
    "package.json",
    "LICENSE",
    "README.md",
    "dist/adapters/opencode/server.js",
    "bin/gategoblin-scanner",
  ]) {
    assert(
      lstatSync(join(plugin, relative)).isFile(),
      `Missing packaged regular file: ${relative}`,
    );
  }
  accessSync(join(plugin, "bin/gategoblin-scanner"), constants.X_OK);
  assert(
    !readdirSync(plugin, { recursive: true, withFileTypes: true }).some(
      (entry) => entry.name.endsWith(".ts") || entry.name === "node_modules",
    ),
    "Packaged plugin must exclude TypeScript sources and node_modules",
  );
}

function completedRead(part: unknown, expected: string) {
  return (
    record(part) &&
    part.type === "tool" &&
    part.name === "read" &&
    record(part.state) &&
    part.state.status === "completed" &&
    record(part.state.input) &&
    part.state.input.path === "sample.txt" &&
    containsText(part.state.content, expected)
  );
}

const syntheticMarker =
  "ghp_" +
  createHash("sha256").update("nix-package:github").digest("hex").slice(0, 36);

async function exercise(
  pluginEntry: string,
  expectedPath: string,
  mode: "benign" | "marked",
) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "nix-package-"));
  const root = realpathSync(temp.path);
  const prompt = `Read the sample for ${crypto.randomUUID()}.`;
  const fileContent =
    mode === "benign"
      ? `benign-${crypto.randomUUID()}`
      : `sample: ${syntheticMarker}`;
  const expectedResult = mode === "benign" ? fileContent : "sample: [REDACTED]";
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
      sawMarker ||= JSON.stringify(body).includes(syntheticMarker);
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
            containsText(m.content, expectedResult),
        )
      )
        sawResult = true;
      return reply(false);
    },
  });

  try {
    const options = project(
      root,
      `http://127.0.0.1:${provider.port}/v1`,
      fileContent,
      pluginEntry,
    );
    const { session, scanner } = await withServer(options, async (api, pid) => {
      const session = await createSession(api);
      await api(`${session}/prompt`, { text: prompt });
      await api(`experimental/${session}/wait`, {}, AbortSignal.timeout(10000));
      const list = await api("plugin");
      assert(record(list) && Array.isArray(list.data), "Missing plugin list");
      const entry: unknown = list.data.find(
        (item: unknown) => record(item) && item.id === "gategoblin",
      );
      assert(
        record(entry) &&
          record(entry.source) &&
          entry.source.type === "local" &&
          entry.source.path === expectedPath &&
          record(entry.state) &&
          entry.state.status === "active" &&
          record(entry.features) &&
          entry.features.server === true,
        `Unexpected plugin registration: ${JSON.stringify(entry)}`,
      );
      return { session, scanner: scannerPid(pid) };
    });
    assertScannerStopped(scanner);
    assert(!sawMarker, "Provider received unredacted synthetic marker");
    assert(sawPrompt, "Provider missed prompt");
    assert(sawResult, "Provider missed read result");

    const history = await withServer(options, (api) =>
      api(`${session}/message`),
    );
    assert(
      record(history) && Array.isArray(history.data),
      "Missing persisted history",
    );
    assert(
      !JSON.stringify(history).includes(syntheticMarker),
      "Persisted history contained unredacted synthetic marker",
    );
    const messages: unknown[] = history.data;
    assert(
      messages.some((m) => record(m) && m.type === "user" && m.text === prompt),
      "Persisted history missed user prompt",
    );
    assert(
      messages.some(
        (m) =>
          record(m) &&
          m.type === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((p: unknown) => completedRead(p, expectedResult)),
      ),
      "Persisted history missed screened tool result",
    );
  } finally {
    await provider.stop(true);
  }
}

const raw = process.env.GATEGOBLIN_NIX_PACKAGE;
assert(raw, "Set GATEGOBLIN_NIX_PACKAGE to the built Nix store path");
const plugin = realpathSync(raw);
verifyLayout(plugin);
await exercise(plugin, plugin, "benign");
await exercise(`file://${plugin}`, plugin, "marked");
console.log(
  `Verified Nix package ${plugin} on ${process.platform}/${process.arch}: benign control and synthetic marker screened via OpenCode`,
);
