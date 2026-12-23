import type { Plugin } from "@opencode/plugin";
import { MAX_REQUEST_FIELDS } from "../../protection/screen.ts";
import { type createScanner, DEFAULT_TIMEOUT_MS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { MAX_JSON_VALUES } from "./tool-json.ts";

type Scanner = Pick<
  ReturnType<typeof createScanner>,
  "screenRequestFields" | "recordFieldLimit"
>;
const refusal =
  "GateGoblin could not verify the model request. Check the scanner and reduce the request.";
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_QUEUE_BYTES = 128 * 1024 * 1024;
const NON_TEXT_DATA_URL =
  /^data:(?:(?:image|audio|video)\/[a-z0-9.+-]+|application\/pdf);base64,/i;
const NON_TEXT_MIME = /^(?:image\/|audio\/|video\/|application\/pdf(?:$|;))/i;
const NON_BASE64 = /[^A-Za-z0-9+/=]/;

// Read the actual body, not a declared Content-Length. A preceding plugin can
// supply a stream. Reject malformed UTF-8 rather than scanning replacement text.
async function readBody(
  request: Request,
  deadline: number,
  reserve: (bytes: number) => void,
) {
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
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, deadline - performance.now());
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (cancelled || performance.now() >= deadline) throw new Error(refusal);
      if (done) return text + decoder.decode();
      reserve(value.byteLength);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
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

// Tool-call history can contain a JSON string inside another JSON string.
// Keep the wire representation and its decoded views in the same scan so
// contextual hits also cover copies elsewhere in the request.
// Skip non-text base64 media payloads so large images, PDFs and audio pass
// through untouched without consuming the 8 MiB text screening budget.
function prepare(scanner: Scanner, wire: string) {
  if (wire.length > MAX_REQUEST_BYTES) throw new Error(refusal);
  let budget = MAX_INPUT_BYTES;
  const strings = new Set<string>();
  const encoded = new Map<string, { doc: unknown; canonical: boolean }>();
  const numbers = new Set<number>();
  const skippedMedia = new WeakMap<object, Set<string>>();
  const imageUrlParents = new WeakSet<object>();
  const fileParents = new WeakSet<object>();
  const sourceParents = new WeakSet<object>();
  const inlineDataParents = new WeakSet<object>();
  const audioParents = new WeakSet<object>();
  let hasSkippedMedia = false;
  let values = MAX_JSON_VALUES;

  function markSkipped(parent: object, key: string) {
    let keys = skippedMedia.get(parent);
    if (!keys) {
      keys = new Set();
      skippedMedia.set(parent, keys);
    }
    keys.add(key);
    hasSkippedMedia = true;
  }

  function isMediaPayload(
    parent: Record<string, unknown>,
    key: string,
    item: string,
  ) {
    if (
      (key === "url" && imageUrlParents.has(parent)) ||
      (key === "image_url" && parent.type === "input_image") ||
      (key === "file_data" &&
        (fileParents.has(parent) || parent.type === "input_file")) ||
      (key === "uri" && parent.type === "file")
    ) {
      if (!NON_TEXT_DATA_URL.test(item)) return false;
      const comma = item.indexOf(",");
      return comma !== -1 && !NON_BASE64.test(item.slice(comma + 1));
    }
    if (key !== "data") return false;
    const isMediaParent =
      (sourceParents.has(parent) &&
        parent.type === "base64" &&
        typeof parent.media_type === "string" &&
        NON_TEXT_MIME.test(parent.media_type)) ||
      (inlineDataParents.has(parent) &&
        ((typeof parent.mimeType === "string" &&
          NON_TEXT_MIME.test(parent.mimeType)) ||
          (typeof parent.mime_type === "string" &&
            NON_TEXT_MIME.test(parent.mime_type)))) ||
      (audioParents.has(parent) && typeof parent.format === "string");
    return isMediaParent && !NON_BASE64.test(item);
  }

  // Only JSON.parse results enter this walk. Unlike tool inputs they cannot
  // supply getters, custom iterators or proxies, and need no defensive copy.
  function inspect(
    item: unknown,
    allowMedia = false,
    parent?: Record<string, unknown>,
    key?: string,
  ) {
    if (--values < 0) throw new Error(refusal);
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new Error(refusal);
      numbers.add(item);
    } else if (typeof item === "string") {
      if (
        allowMedia &&
        parent &&
        key !== undefined &&
        isMediaPayload(parent, key, item)
      ) {
        markSkipped(parent, key);
        return;
      }
      decode(item);
    } else if (Array.isArray(item)) {
      for (const child of item as unknown[]) inspect(child, allowMedia);
    } else if (isRecord(item)) {
      for (const childKey of Object.keys(item)) {
        const child = item[childKey];
        // Only enter media-skip mode under top-level message arrays
        // (Chat/Anthropic messages, Responses input array, Gemini contents),
        // and turn it off for metadata, tool inputs and Gemini call/response
        // payloads inside them.
        const childAllowsMedia =
          item === value
            ? (childKey === "messages" ||
                childKey === "input" ||
                childKey === "contents") &&
              Array.isArray(child)
            : allowMedia &&
              childKey !== "metadata" &&
              childKey !== "functionCall" &&
              childKey !== "functionResponse" &&
              childKey !== "args" &&
              !(childKey === "input" && isRecord(child));
        if (childAllowsMedia && isRecord(child)) {
          if (childKey === "image_url") imageUrlParents.add(child);
          else if (childKey === "file") fileParents.add(child);
          else if (childKey === "source") sourceParents.add(child);
          else if (childKey === "inlineData" || childKey === "inline_data")
            inlineDataParents.add(child);
          else if (childKey === "input_audio") audioParents.add(child);
        }
        decode(childKey);
        inspect(child, childAllowsMedia, item, childKey);
      }
    }
  }

  function decode(item: string) {
    if (!item || strings.has(item)) return;
    // The wire occupies the last slot. Each earlier field needs one LF.
    if (strings.size >= MAX_REQUEST_FIELDS - 1) {
      scanner.recordFieldLimit();
      throw new Error(refusal);
    }
    budget -= Buffer.byteLength(item) + 1;
    if (budget < 0) throw new Error(refusal);
    strings.add(item);
    if (!/^\s*[\[{"]/.test(item)) return;
    let inner: unknown;
    try {
      inner = JSON.parse(item);
    } catch {
      // The supplied text is already included. Only complete JSON gives
      // backslashes a meaning beyond their literal spelling.
      return;
    }
    // Ignore outer whitespace only for the duplicate-key check. Rewriting
    // still requires an exact round trip, including any trailing newline.
    const serialized = JSON.stringify(inner);
    const canonical = serialized === item;
    if (
      !canonical &&
      typeof inner !== "string" &&
      item.trim() !== serialized &&
      memberCount(item) !== memberCount(serialized)
    )
      throw new Error(refusal);
    inspect(inner);
    encoded.set(item, { doc: inner, canonical });
  }

  const value: unknown = JSON.parse(wire);
  // Both native drivers serialize with JSON.stringify. Reject lossy parses
  // (such as duplicate keys) before relying on the decoded representation.
  if (!isRecord(value) || JSON.stringify(value) !== wire)
    throw new Error(refusal);
  inspect(value, true);
  const { runs, groups, joined } = providerText(value);
  for (const text of joined) inspect(text);
  // Keep contextual repeats in numeric literals visible even after their
  // assignment is removed. Never replace a JSON number with a string.
  const numeric = [...numbers].join("\n");
  if (numeric) inspect(numeric);
  const scanWire = hasSkippedMedia
    ? JSON.stringify(value, function (this: object, key, item: unknown) {
        return skippedMedia.get(this)?.has(key) ? "" : item;
      })
    : wire;
  budget -= Buffer.byteLength(scanWire);
  if (budget < 0) throw new Error(refusal);
  const originalFields = [...strings];
  // A literal surrogate escape in sample code need not represent a Unicode
  // scalar. Normalize only scanner fields, never the original wire text.
  const fields = originalFields.map((field) => field.toWellFormed());
  fields.push(scanWire);
  return {
    value,
    encoded,
    groups,
    runs,
    numeric,
    skippedMedia,
    hasSkippedMedia,
    fields,
    originalFields,
  };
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
  for (let i = 0; i < originalFields.length; i++)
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
  for (const [source, { doc, canonical }] of request.encoded) {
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
    if ((canonical ? source : JSON.stringify(doc)) === next) continue;
    if (canonical) edits.set(source, next);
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
  const rewriteWith = (blankMedia: boolean) =>
    JSON.stringify(value, function (this: object, key, item: unknown) {
      if (request.skippedMedia.get(this)?.has(key))
        return blankMedia ? "" : item;
      if (item && typeof item === "object") {
        if (
          examples.has(this) ||
          (schemas.has(this) && key === "examples" && Array.isArray(item))
        )
          examples.add(item);
        else if (schemas.has(this)) schemas.add(item);
      }
      return replace(key, item, this !== value.metadata && !examples.has(this));
    });
  const screened = rewriteWith(false);
  const screenedScanWire = request.hasSkippedMedia
    ? rewriteWith(true)
    : screened;
  if (
    screened === wire ||
    // JSON escapes can recreate a literal repeat on the wire after editing
    // the assignment that made it detectable in the first scan.
    !result.excludesFindings?.(screenedScanWire)
  )
    throw new Error(refusal);
  return { screened, scanWire: screenedScanWire, proof: result.proof };
}

async function screenRequest(
  scanner: Scanner,
  wire: string,
  deadline: number,
  signal?: AbortSignal,
) {
  // Release the original parse tree and wire string before building verification views.
  const edit = await rewrite(scanner, wire, deadline, signal);
  if (!edit) return wire;
  wire = "";
  const { screened, scanWire, proof } = edit;
  const checked = await scanner.screenRequestFields(
    prepare(scanner, scanWire).fields,
    {
      ...(signal && { signal }),
      ...(proof && { verify: proof }),
      timeoutMs: deadline - performance.now(),
    },
  );
  if (checked.kind !== "clean") throw new Error(refusal);
  return screened;
}

// Read streams concurrently. Hold the slot from complete input through
// verification, so a stalled reader never takes the slot.
function requestQueue(scanner: Scanner) {
  let count = 0,
    bytes = 0;
  const ready = new Set<() => void>();

  return async (input: Request | string) => {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    const signal = typeof input === "string" ? undefined : input.signal;
    if (count >= 32) {
      if (typeof input !== "string") void input.body?.cancel().catch(() => {});
      throw new Error(refusal);
    }
    count++;
    let held = 0;
    function reserve(size: number) {
      if (held + size > MAX_REQUEST_BYTES || bytes + size > MAX_QUEUE_BYTES)
        throw new Error(refusal);
      held += size;
      bytes += size;
    }
    const turn = Promise.withResolvers<void>();
    try {
      let wire: string;
      if (typeof input === "string") {
        reserve(Buffer.byteLength(input));
        wire = input;
      } else wire = await readBody(input, deadline, reserve);

      signal?.throwIfAborted();
      ready.add(turn.resolve);
      if (ready.size > 1) {
        const cancel = () => turn.reject(new Error(refusal));
        const timer = setTimeout(cancel, deadline - performance.now());
        signal?.addEventListener("abort", cancel, { once: true });
        try {
          await turn.promise;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
        }
      }
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new Error(refusal);
      const body = wire;
      wire = "";
      const screened = await screenRequest(scanner, body, deadline, signal);
      if (performance.now() >= deadline) throw new Error(refusal);
      return screened;
    } finally {
      count--;
      bytes -= held;
      const active = ready.values().next().value === turn.resolve;
      ready.delete(turn.resolve);
      if (active) ready.values().next().value?.();
    }
  };
}

export async function registerRequestScreening(
  session: Plugin.Context["session"],
  scanner: Scanner,
) {
  const screen = requestQueue(scanner);
  await session.hook("http.request", async (event) => {
    try {
      const { request } = event;
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const body = await screen(request);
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
      event.frame = await screen(event.frame);
    } catch {
      throw new Error(refusal);
    }
  });
}
