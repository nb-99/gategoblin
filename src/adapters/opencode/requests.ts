import type { Plugin } from "@opencode/plugin";
import { MAX_REQUEST_FIELDS } from "../../protection/screen.ts";
import { type createScanner, DEFAULT_TIMEOUT_MS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { jsonSnapshot, MAX_JSON_VALUES } from "./tool-json.ts";

type Scanner = Pick<
  ReturnType<typeof createScanner>,
  "screenRequestFields" | "recordFieldLimit"
>;
const refusal =
  "GateGoblin could not verify the model request. Check the scanner and reduce the request.";

// Read the actual body, not a declared Content-Length. A preceding plugin can
// supply a stream. Reject malformed UTF-8 rather than scanning replacement text.
async function readBody(request: Request, deadline: number) {
  if (
    request.method !== "POST" ||
    !request.body ||
    request.headers.has("content-encoding") ||
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    throw new Error(refusal);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let remaining = MAX_INPUT_BYTES;
  let text = "";
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, deadline - performance.now());
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (expired || performance.now() >= deadline) throw new Error(refusal);
      if (done) return text + decoder.decode();
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error(refusal);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function textBlock(value: unknown): value is { text: string } {
  return (
    !!value &&
    typeof value === "object" &&
    "text" in value &&
    typeof value.text === "string"
  );
}

type ReplyPart = { text: string; replace: (text: string) => void };

function assistantText(message: unknown): ReplyPart[] {
  if (
    !message ||
    typeof message !== "object" ||
    !("role" in message) ||
    message.role !== "assistant" ||
    !("content" in message)
  )
    return [];
  const { content } = message;
  if (typeof content === "string")
    return [
      {
        text: content,
        replace(text) {
          message.content = text;
        },
      },
    ];
  if (!Array.isArray(content)) return [];
  return (content as unknown[]).filter(textBlock).map((block) => ({
    text: block.text,
    replace(text) {
      block.text = text;
    },
  }));
}

// Reasoning can separate commentary and the final answer within one reply.
// A user message or a tool call still ends the run.
function assistantRuns(value: object) {
  const runs: ReplyPart[][] = [];
  if (!("input" in value) || !Array.isArray(value.input)) return runs;
  let run: ReplyPart[] | undefined;
  for (const message of value.input as unknown[]) {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "reasoning"
    )
      continue;
    const blocks = assistantText(message);
    if (!blocks.length) run = undefined;
    else if (!run) run = blocks;
    else {
      if (runs.at(-1) !== run) runs.push(run);
      run.push(...blocks);
    }
  }
  return runs;
}

// With one unambiguous replacement, preserve the original item boundaries
// and redact every piece of the same match. Never guess at multiple ranges.
function redactRun(blocks: ReplyPart[], edits: ReadonlyMap<string, string>) {
  const source = blocks.map((b) => b.text).join("");
  const expected = edits.get(source);
  if (
    expected === undefined ||
    blocks.map((b) => edits.get(b.text) ?? b.text).join("") === expected
  )
    return;
  const [before, after, extra] = expected.split("[REDACTED]");
  if (
    before === undefined ||
    after === undefined ||
    extra !== undefined ||
    source.includes("[REDACTED]") ||
    !source.startsWith(before) ||
    !source.endsWith(after) ||
    before.length + after.length >= source.length ||
    blocks.some((b) => edits.has(b.text))
  )
    throw new Error(refusal);
  let start = before.length,
    end = source.length - after.length;
  for (const block of blocks) {
    const { text } = block;
    if (start < text.length && end > 0)
      block.replace(
        text.slice(0, Math.max(0, start)) + "[REDACTED]" + text.slice(end),
      );
    start -= text.length;
    end -= text.length;
  }
}

// Only called on valid JSON. Each object member contributes one colon outside
// strings. Parsing cannot add members, but a duplicate key loses at least one,
// even if the keys use different escapes or the lost value was another object.
function memberCount(json: string) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (json[i] === "\\") i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ":") count++;
  }
  return count;
}

// Tool-call history can contain a JSON string inside another JSON string.
// Keep the wire representation and its decoded views in the same scan so
// contextual hits also cover copies elsewhere in the request.
function requestViews(wire: string) {
  if (
    wire.length > MAX_INPUT_BYTES ||
    Buffer.byteLength(wire) > MAX_INPUT_BYTES
  )
    throw new Error(refusal);
  const encoded = new Map<string, unknown>();
  const groups: string[][] = [];
  let remaining = MAX_INPUT_BYTES;
  let values = MAX_JSON_VALUES;
  function inspect(key: string, item: unknown): unknown {
    if (--values < 0) throw new Error(refusal);
    if (
      (key === "content" || key === "output") &&
      Array.isArray(item) &&
      item.length > 1
    ) {
      const texts = (item as unknown[])
        .filter(textBlock)
        .map((block) => block.text);
      if (texts.length > 1) groups.push(texts);
    }
    if (
      typeof item !== "string" ||
      !/^\s*[\[{]/.test(item) ||
      encoded.has(item)
    )
      return item;
    remaining -= Buffer.byteLength(item);
    if (remaining < 0) throw new Error(refusal);
    let inner: unknown;
    try {
      inner = JSON.parse(item);
    } catch {
      return item;
    }
    // Traverse parsed JSON only. A parse failure in an outer text fragment
    // must not swallow a budget failure from an inner document.
    const canonical = JSON.stringify(inner, inspect);
    if (canonical !== item && memberCount(item) !== memberCount(canonical))
      throw new Error(refusal);
    encoded.set(item, inner);
    return item;
  }
  const value: unknown = JSON.parse(wire);
  // Both native drivers serialize with JSON.stringify. Reject lossy parses
  // (such as duplicate keys) before relying on the decoded representation.
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(value, inspect) !== wire
  )
    throw new Error(refusal);
  const joined = groups.map((texts) => texts.join(""));
  const runs = assistantRuns(value);
  for (const run of runs) joined.push(run.map((b) => b.text).join(""));
  return {
    value,
    encoded,
    groups,
    runs,
    views: [value, ...encoded.values(), ...joined],
  };
}

async function scan(scanner: Scanner, wire: string, deadline: number) {
  const { value, encoded, groups, runs, views } = requestViews(wire);
  const snapshot = jsonSnapshot(
    views,
    MAX_INPUT_BYTES,
    MAX_REQUEST_FIELDS,
    scanner.recordFieldLimit,
  );
  if (!snapshot) throw new Error(refusal);
  const { fields } = snapshot;
  const result = await scanner.screenRequestFields(fields, {
    timeoutMs: deadline - performance.now(),
  });
  if (result.kind === "failed") throw new Error(refusal);
  return { value, encoded, groups, runs, fields, result };
}

async function screenRequest(
  scanner: Scanner,
  wire: string,
  deadline = performance.now() + DEFAULT_TIMEOUT_MS,
) {
  const { value, encoded, groups, runs, fields, result } = await scan(
    scanner,
    wire,
    deadline,
  );
  if (result.kind === "clean") return wire;

  // Only edit string values. An affected key or a context-only finding that
  // cannot be mapped back safely must not survive the final verification.
  const edits = new Map<string, string>();
  for (let i = 1; i < fields.length; i++)
    if (fields[i] !== result.fields[i])
      edits.set(fields[i]!, result.fields[i]!);
  if (!edits.size) throw new Error(refusal);
  function replace(key: string, item: unknown, protocol = true): unknown {
    if (edits.has(key)) throw new Error(refusal);
    if (typeof item !== "string" || !edits.has(item)) return item;
    if (
      protocol &&
      [
        "model",
        "name",
        "type",
        "role",
        "id",
        "previous_response_id",
        "call_id",
        "tool_call_id",
      ].includes(key)
    )
      throw new Error(refusal);
    return edits.get(item);
  }
  // Inner documents were collected first. Re-escape only changed values.
  for (const [source, doc] of encoded) {
    const original = JSON.stringify(doc);
    // An id in a quoted example or historical argument is not a call ID.
    const next = JSON.stringify(doc, (key, item: unknown) =>
      replace(key, item, false),
    );
    if (original === next) continue;
    if (original === source) edits.set(source, next);
    else {
      // A formatted example is ordinary text. Keep its whitespace and number
      // spellings when the raw edit also satisfies every decoded edit.
      const text = edits.get(source);
      if (!text || JSON.stringify(JSON.parse(text)) !== next)
        throw new Error(refusal);
    }
  }
  // Redacting an assignment can remove the only evidence that a split copy
  // is sensitive. Require the original joined finding to survive reconstruction.
  for (const texts of groups) {
    const expected = edits.get(texts.join(""));
    if (
      expected !== undefined &&
      texts.map((text) => edits.get(text) ?? text).join("") !== expected
    )
      throw new Error(refusal);
  }
  for (const run of runs) redactRun(run, edits);
  // Never give unrelated sessions a shared literal redaction as a cache key.
  if (
    "prompt_cache_key" in value &&
    typeof value.prompt_cache_key === "string" &&
    edits.has(value.prompt_cache_key)
  )
    delete value.prompt_cache_key;
  const screened = JSON.stringify(value, replace);
  if (
    screened === wire ||
    (await scan(scanner, screened, deadline)).result.kind !== "clean"
  )
    throw new Error(refusal);
  return screened;
}

export async function registerRequestScreening(
  session: Plugin.Context["session"],
  scanner: Scanner,
) {
  await session.hook("http.request", async (event) => {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    try {
      const { request } = event;
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const body = await screenRequest(
        scanner,
        await readBody(request, deadline),
        deadline,
      );
      event.request = new Request(request.url, {
        method: "POST",
        headers,
        body,
      });
    } catch {
      // The host short-circuits before dispatch. Never include a parser error.
      event.response = Response.json(
        { error: { message: refusal } },
        { status: 403 },
      );
    }
  });
  await session.hook("experimental.ws.send", async (event) => {
    try {
      event.frame = await screenRequest(scanner, event.frame);
    } catch {
      throw new Error(refusal);
    }
  });
}
