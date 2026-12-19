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

type Readers = { active: number; bytes: number };

// Read the actual body, not a declared Content-Length. A preceding plugin can
// supply a stream. Reject malformed UTF-8 rather than scanning replacement text.
async function readBody(request: Request, deadline: number, readers: Readers) {
  if (
    request.method !== "POST" ||
    !request.body ||
    request.headers.has("content-encoding") ||
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    throw new Error(refusal);
  const { signal } = request;
  signal.throwIfAborted();
  if (readers.active >= 32) {
    void request.body.cancel().catch(() => {});
    throw new Error(refusal);
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let remaining = MAX_INPUT_BYTES;
  let text = "";
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, deadline - performance.now());
  readers.active++;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (cancelled || performance.now() >= deadline) throw new Error(refusal);
      if (done) return text + decoder.decode();
      if (
        value.byteLength > remaining ||
        readers.bytes + value.byteLength > 32 * 1024 * 1024
      )
        throw new Error(refusal);
      readers.bytes += value.byteLength;
      remaining -= value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    readers.active--;
    readers.bytes -= MAX_INPUT_BYTES - remaining;
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

type TextPart = { text: string };
type ReplyPart = TextPart & { replace: (text: string) => void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function blocks(value: unknown): TextPart[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).filter(
    (part): part is TextPart => isRecord(part) && typeof part.text === "string",
  );
}

function assistantText(message: Record<string, unknown>): ReplyPart[] {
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
  return blocks(content).map((block) => ({
    text: block.text,
    replace(text) {
      block.text = text;
    },
  }));
}

// Only the provider's message list defines which pieces of text belong
// together. A JSON document inside a tool result is data, not another turn.
function providerText(value: Record<string, unknown>) {
  const runs: ReplyPart[][] = [];
  const groups: TextPart[][] = [];
  function group(parts: TextPart[]) {
    if (parts.length > 1) groups.push(parts);
  }
  for (const messages of [value.messages, value.input]) {
    if (!Array.isArray(messages)) continue;
    let reply: ReplyPart[] = [];
    let combined: TextPart[] = [];
    function finish() {
      if (reply.length > 1) runs.push(reply);
      if (combined.length > reply.length) group(combined);
      reply = [];
      combined = [];
    }
    for (const message of messages as unknown[]) {
      if (!isRecord(message)) {
        finish();
        continue;
      }
      if (message.type === "reasoning") {
        const summary = blocks(message.summary);
        group(summary);
        for (const part of summary) combined.push(part);
        continue;
      }
      if (message.role !== "assistant") {
        group(blocks(message.content));
        group(blocks(message.output));
        finish();
        continue;
      }
      const parts = assistantText(message);
      group(parts);
      for (const part of parts) {
        reply.push(part);
        combined.push(part);
      }
      // Chat Completions can attach a call to the last text of a reply.
      if (
        (Array.isArray(message.tool_calls) && message.tool_calls.length) ||
        message.function_call
      )
        finish();
    }
    finish();
  }
  const joined = new Set(
    [...runs, ...groups].map((parts) =>
      parts.map((part) => part.text).join(""),
    ),
  );
  return { runs, groups, joined };
}

// With one unambiguous replacement, preserve the original item boundaries
// and redact every piece of the same match. Never guess at multiple ranges.
function redactRun(
  blocks: ReplyPart[],
  edits: ReadonlyMap<string, string>,
  joinedEdits: Map<TextPart, string>,
) {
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
    if (text.length && start < text.length && end > 0) {
      const prefix = text.slice(0, Math.max(0, start));
      const suffix = text.slice(end);
      block.replace(prefix + "[REDACTED]" + suffix);
      // A combined scan has one replacement for the entire match, even
      // though each affected wire item needs its own placeholder.
      joinedEdits.set(
        block,
        prefix + (start >= 0 ? "[REDACTED]" : "") + suffix,
      );
    }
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

function decodeEscapes(text: string) {
  return text.replace(
    /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/g,
    (escape) => JSON.parse(`"${escape}"`) as string,
  );
}

// Tool-call history can contain a JSON string inside another JSON string.
// Keep the wire representation and its decoded views in the same scan so
// contextual hits also cover copies elsewhere in the request.
function requestViews(wire: string) {
  const encoded = new Map<string, unknown>();
  const fragments = new Map<string, string>();
  const numbers = new Set<number>();
  let remaining = MAX_INPUT_BYTES;
  let values = MAX_JSON_VALUES;
  function inspect(key: string, item: unknown): unknown {
    if (--values < 0) throw new Error(refusal);
    if (typeof item === "number") numbers.add(item);
    decode(key);
    if (typeof item === "string") decode(item);
    return item;
  }
  function decode(item: string) {
    if (encoded.has(item)) return;
    if (!/^\s*[\[{"]/.test(item)) {
      inspectFragment(item);
      return;
    }
    remaining -= Buffer.byteLength(item);
    if (remaining < 0) throw new Error(refusal);
    let inner: unknown;
    try {
      inner = JSON.parse(item);
    } catch {
      inspectFragment(item);
      return;
    }
    // Traverse parsed JSON only. A parse failure in an outer text fragment
    // must not swallow a budget failure from an inner document.
    const canonical = JSON.stringify(inner, inspect);
    if (canonical !== item && memberCount(item) !== memberCount(canonical))
      throw new Error(refusal);
    encoded.set(item, inner);
  }
  // Logs and parser excerpts can contain escaped text without being JSON
  // documents. Decode complete escapes for detection only.
  function inspectFragment(text: string) {
    if (text.includes("\\") && !fragments.has(text)) {
      remaining -= Buffer.byteLength(text);
      if (remaining < 0 || --values < 0) throw new Error(refusal);
      const decoded = decodeEscapes(text);
      if (decoded === text) return;
      fragments.set(text, decoded);
      decode(decoded);
    }
  }
  const value: unknown = JSON.parse(wire);
  // Both native drivers serialize with JSON.stringify. Reject lossy parses
  // (such as duplicate keys) before relying on the decoded representation.
  if (!isRecord(value) || JSON.stringify(value, inspect) !== wire)
    throw new Error(refusal);
  const { runs, groups, joined } = providerText(value);
  for (const text of joined) decode(text);
  // Keep contextual repeats in numeric literals visible even after their
  // assignment is removed. Never replace a JSON number with a string.
  const numeric = [...numbers].join("\n");
  return {
    value,
    encoded,
    groups,
    runs,
    numeric,
    fragments,
    views: [
      value,
      ...encoded.values(),
      ...joined,
      ...new Set(fragments.values()),
      ...(numeric ? [numeric] : []),
    ],
  };
}

function prepare(scanner: Scanner, wire: string) {
  if (wire.length > MAX_INPUT_BYTES) throw new Error(refusal);
  const wireBytes = Buffer.byteLength(wire);
  if (wireBytes > MAX_INPUT_BYTES) throw new Error(refusal);
  const { views, ...request } = requestViews(wire);
  // JSON escapes can form a token that is absent from every decoded field.
  // Reserve a separate field and its LF without escaping the wire again.
  const snapshot = jsonSnapshot(
    views,
    MAX_INPUT_BYTES - wireBytes - 1,
    MAX_REQUEST_FIELDS - 1,
    scanner.recordFieldLimit,
  );
  if (!snapshot) throw new Error(refusal);
  // A literal surrogate escape in sample code need not represent a Unicode
  // scalar. Normalize only scanner fields, never the original wire text.
  const fields = snapshot.fields.map((field) => field.toWellFormed());
  fields.push(wire);
  return { ...request, fields, originalFields: snapshot.fields };
}

async function rewrite(
  scanner: Scanner,
  wire: string,
  deadline: number,
  signal?: AbortSignal,
) {
  const request = prepare(scanner, wire);
  const { value, fields, originalFields } = request;
  const result = await scanner.screenRequestFields(fields, {
    ...(signal && { signal }),
    timeoutMs: deadline - performance.now(),
  });
  if (result.kind === "failed") throw new Error(refusal);
  if (result.kind === "clean") return;

  // Only edit string values. An affected key or a context-only finding that
  // cannot be mapped back safely must not survive the final verification.
  const edits = new Map<string, string>();
  for (let i = 1; i < originalFields.length; i++)
    if (fields[i] !== result.fields[i]) {
      if (fields[i] !== originalFields[i]) throw new Error(refusal);
      edits.set(fields[i]!, result.fields[i]!);
    }
  if (!edits.size || edits.has(request.numeric)) throw new Error(refusal);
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
  for (const [source, doc] of request.encoded) {
    const original = JSON.stringify(doc);
    // An id in a quoted example or historical argument is not a call ID.
    const next = JSON.stringify(doc, (key, item: unknown) =>
      replace(key, item, false),
    );
    // Never overwrite a raw finding with a reconstruction that only reflects
    // decoded findings. Check raw edits even when the decoded value was clean.
    const raw = edits.get(source);
    if (raw !== undefined) {
      if (JSON.stringify(JSON.parse(raw)) !== next) throw new Error(refusal);
      continue;
    }
    if (original === next) continue;
    if (original === source) edits.set(source, next);
    else if (typeof doc === "string") {
      // Preserve whitespace around the literal. Its escapes may be the very
      // reason the scanner could only edit the decoded text.
      edits.set(
        source,
        source.slice(0, source.indexOf('"')) +
          next +
          source.slice(source.lastIndexOf('"') + 1),
      );
    } else throw new Error(refusal);
  }
  for (const [source, decoded] of request.fragments) {
    const expected = edits.get(decoded);
    if (
      expected !== undefined &&
      decodeEscapes(edits.get(source) ?? source) !== expected
    )
      throw new Error(refusal);
  }
  // Redacting an assignment can remove the only evidence that a split copy
  // is sensitive. Require the original joined finding to survive reconstruction.
  const joinedEdits = new Map<TextPart, string>();
  for (const run of request.runs) redactRun(run, edits, joinedEdits);
  for (const parts of request.groups) {
    const expected = edits.get(parts.map((part) => part.text).join(""));
    if (
      expected !== undefined &&
      parts
        .map(
          (part) => joinedEdits.get(part) ?? edits.get(part.text) ?? part.text,
        )
        .join("") !== expected
    )
      throw new Error(refusal);
  }
  // Never give unrelated sessions a shared literal redaction as a cache key.
  if (
    typeof value.prompt_cache_key === "string" &&
    edits.has(value.prompt_cache_key)
  )
    delete value.prompt_cache_key;
  // Only schema examples and metadata use caller-defined identifier values.
  // Track their parents by identity so a similarly named message field cannot
  // turn a protocol identifier into editable text.
  const schemas = new WeakSet<object>();
  const examples = new WeakSet<object>();
  if (Array.isArray(value.tools)) {
    for (const tool of value.tools as unknown[]) {
      if (!isRecord(tool)) continue;
      const fn = isRecord(tool.function) ? tool.function : tool;
      if (isRecord(fn.parameters)) schemas.add(fn.parameters);
    }
  }
  const screened = JSON.stringify(
    value,
    function (this: object, key, item: unknown) {
      if (item && typeof item === "object") {
        if (
          examples.has(this) ||
          (schemas.has(this) && key === "examples" && Array.isArray(item))
        )
          examples.add(item);
        else if (schemas.has(this)) schemas.add(item);
      }
      return replace(key, item, this !== value.metadata && !examples.has(this));
    },
  );
  if (
    screened === wire ||
    // JSON escapes can recreate a literal repeat on the wire after editing
    // the assignment that made it detectable in the first scan.
    !result.excludesFindings?.(screened)
  )
    throw new Error(refusal);
  return { screened, proof: result.proof };
}

async function screenRequest(
  scanner: Scanner,
  wire: string,
  deadline = performance.now() + DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
) {
  // Release the original parse tree before building the verification views.
  const edit = await rewrite(scanner, wire, deadline, signal);
  if (!edit) return wire;
  const { screened, proof } = edit;
  const checked = await scanner.screenRequestFields(
    prepare(scanner, screened).fields,
    {
      ...(signal && { signal }),
      ...(proof && { verify: proof }),
      timeoutMs: deadline - performance.now(),
    },
  );
  if (checked.kind !== "clean") throw new Error(refusal);
  return screened;
}

export async function registerRequestScreening(
  session: Plugin.Context["session"],
  scanner: Scanner,
) {
  // Streams can stall before submitting any work to the scanner FIFO.
  const readers = { active: 0, bytes: 0 };
  await session.hook("http.request", async (event) => {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    try {
      const { request } = event;
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const body = await screenRequest(
        scanner,
        await readBody(request, deadline, readers),
        deadline,
        request.signal,
      );
      request.signal.throwIfAborted();
      event.request = new Request(request, { headers, body });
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
