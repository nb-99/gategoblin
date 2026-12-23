import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { isProxy } from "node:util/types";
import { MAX_FIELDS } from "../../protection/screen.ts";
import type { FieldDecision } from "../scanner/findings.ts";
import { type createScanner, DEFAULT_TIMEOUT_MS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { decodeInlineText } from "./attachment.ts";
import { jsonSnapshot, MAX_JSON_VALUES } from "./tool-json.ts";

type Scanner = Pick<
  ReturnType<typeof createScanner>,
  "screenFields" | "screenArguments" | "recordFieldLimit"
>;

type ContentBlock = Exclude<
  Extract<
    ToolHooks["execute.after"],
    { status: "completed" }
  >["result"]["content"],
  string | undefined
>[number];

function blockFields(count: number) {
  return count > 1 ? count + 1 : count;
}

function remainingBytes(blocks: readonly string[]) {
  let remaining = MAX_INPUT_BYTES;
  for (const text of blocks) {
    if (text.length > remaining) return -1;
    const bytes = Buffer.byteLength(text);
    remaining -= blocks.length > 1 ? 2 * bytes + 1 : bytes;
    if (remaining < 0) break;
  }
  return remaining;
}

async function screenToolBlocks(
  scanner: Scanner,
  blocks: readonly string[],
  related: readonly string[] = [],
  deadline = performance.now() + DEFAULT_TIMEOUT_MS,
): Promise<{ decision: FieldDecision; related: string[] }> {
  const count = blocks.length;
  if (!count && !related.length)
    return { decision: { kind: "clean", fields: [] }, related: [] };
  if (blockFields(count) + related.length > MAX_FIELDS) {
    scanner.recordFieldLimit();
    return { decision: { kind: "failed" }, related: [] };
  }
  const fields = [...blocks];
  if (count > 1) fields.push(blocks.join(""));
  const relatedStart = fields.length;
  const result = await scanner.screenFields([...fields, ...related], {
    timeoutMs: deadline - performance.now(),
  });
  if (result.kind === "failed") return { decision: result, related: [] };
  const texts = result.fields.slice(0, count);
  const screenedRelated = result.fields.slice(relatedStart);
  if (count > 1) {
    const joined = result.fields[count]!;
    if (texts.some((text, i) => text !== fields[i])) {
      if (texts.join("") !== joined)
        return { decision: { kind: "failed" }, related: [] };
    } else if (joined !== fields[count])
      return {
        decision: { kind: "redacted", fields: [joined] },
        related: screenedRelated,
      };
  }
  return {
    decision: { kind: result.kind, fields: texts },
    related: screenedRelated,
  };
}

// HTTP delivery uses LF separators. Clients can also concatenate the blocks
// directly. Include both views and any structured fields in one repeat scan.
export async function screenBlocks(
  scanner: Scanner,
  blocks: readonly string[],
  related: readonly string[] = [],
  deadline = performance.now() + DEFAULT_TIMEOUT_MS,
): Promise<FieldDecision> {
  if (!blocks.length) return { kind: "failed" };
  return (await screenToolBlocks(scanner, blocks, related, deadline)).decision;
}

const withheld =
  "GateGoblin withheld the tool response because it could not verify all of its text.";

function permissionPrototype(failure: Error) {
  // Only inspect data properties. An earlier hook can install accessors.
  const cause: unknown = Object.getOwnPropertyDescriptor(
    failure,
    "error",
  )?.value;
  if (!(cause instanceof Error)) return null;
  const tag: unknown = Object.getOwnPropertyDescriptor(cause, "_tag")?.value;
  return tag === "Permission.BlockedError" ||
    tag === "Permission.CorrectedError"
    ? Reflect.getPrototypeOf(cause)
    : null;
}

// OpenCode 2.6.7 classifies refusals with instanceof against private classes.
// Expose that identity only to prototype checks. Normal property reads must
// never reach the original cause, its getters or its serialization methods.
function screenedError(message: string, prototype: object | null) {
  const failure = new Error(message);
  if (!prototype) return failure;
  const rejection = new Proxy(
    Object.assign(new Error(message), { feedback: message }),
    { getPrototypeOf: () => prototype },
  );
  return Object.assign(failure, { error: rejection });
}

export async function registerToolScreening(
  tool: Plugin.Context["tool"],
  scanner: Scanner,
) {
  const unverified =
    "GateGoblin could not verify the tool call. Check the scanner and revise the request.";
  // Reserve the terminal text plus the LF before the JSON fields.
  function resultSnapshot<T>(value: T, remaining: number, reserved = 1) {
    const budget = remaining - (reserved > 0 ? 1 : 0);
    const maxFields = MAX_FIELDS - reserved;
    if (budget <= 0 || maxFields <= 0) {
      if (maxFields <= 0) scanner.recordFieldLimit();
      return undefined;
    }
    return jsonSnapshot(
      value,
      budget,
      maxFields,
      scanner.recordFieldLimit,
      "terminal",
    );
  }

  async function checkCall(event: ToolHooks["execute.before"]) {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    // OpenCode owns repair and decoding. Its repair notes can depend on the
    // identity of event.input, so use the snapshot only for screening.
    const name = event.tool;
    if (typeof name !== "string") return unverified;
    const input = jsonSnapshot(
      event.input,
      remainingBytes([name]) - 1,
      MAX_FIELDS - 1,
      scanner.recordFieldLimit,
    );
    if (!input)
      return `Use plain JSON with at most ${MAX_JSON_VALUES} values and ${MAX_FIELDS - 2} distinct nonempty keys and strings. Limit the tool name, JSON and decoded text to 8 MiB.`;
    // OpenCode can echo an unknown name in an error without execute.after.
    const checked = await scanner.screenArguments([...input.fields, name], {
      timeoutMs: deadline - performance.now(),
    });
    if (checked.kind === "withheld")
      return "Revise the tool name or arguments to remove flagged values.";
    return checked.kind === "clean" ? undefined : unverified;
  }

  await tool.hook("execute.before", async (event) => {
    // OpenCode skips execute.after on rejection. Never propagate an exception
    // from inspecting plugin-owned properties or attach it as the cause.
    const refusal = await checkCall(event).catch(() => unverified);
    if (refusal) throw new Error(refusal);
  });

  await tool.hook("execute.after", async (event) => {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    // The promise adapter copies replacements back only if the hook resolves.
    // Keep the withholding notice even when reading a tool property throws.
    try {
      // OpenCode unwraps nested causes in preference to a rewritten message.
      // Replace the entire error. The host normalizes a plain Error to Tool.Error.
      if (event.status === "error") {
        const failure: { error: Error } = event;
        const original = event.error;
        failure.error = new Error(withheld);
        const prototype = permissionPrototype(original);
        if (prototype) failure.error = screenedError(withheld, prototype);
        const { message, metadata } = original;
        if (typeof message !== "string") return;
        const texts = [message];
        const remaining = remainingBytes(texts);
        if (remaining < 0) return;
        // Errors never preserve metadata; if metadata exceeds budget, drop it
        // and still screen the error message.
        const related =
          metadata === undefined
            ? []
            : (resultSnapshot({ metadata }, remaining)?.fields ?? []);
        const result = await screenBlocks(scanner, texts, related, deadline);
        if (result.kind !== "failed")
          failure.error = screenedError(result.fields[0]!, prototype);
        return;
      }

      const original = event.result;
      event.result = { content: withheld };
      const raw = original.content;
      if (
        raw !== undefined &&
        typeof raw !== "string" &&
        (!Array.isArray(raw) || isProxy(raw))
      )
        return;
      const blocks: readonly ContentBlock[] =
        raw === undefined
          ? []
          : typeof raw === "string"
            ? [{ type: "text", text: raw }]
            : raw;
      // An earlier hook's iterator need not respect the array length.
      const count = blocks.length;
      const outBlocks: ContentBlock[] = [];
      const texts: string[] = [];
      const textSlots: number[] = [];
      const fileFields: string[] = [];
      const fileEdits: (((value: string) => void) | null)[] = [];
      let textBytes = 0;
      let fileBytes = 0;
      const usedBytes = () =>
        (texts.length > 1 ? 2 * textBytes + texts.length : textBytes) +
        fileBytes;

      for (let i = 0; i < count; i++) {
        const block = blocks[i];
        if (!block || typeof block !== "object") return;
        if (block.type === "text") {
          const { text } = block;
          if (typeof text !== "string") return;
          if (text.length > MAX_INPUT_BYTES) return;
          textSlots.push(outBlocks.length);
          texts.push(text);
          textBytes += Buffer.byteLength(text);
          if (blockFields(texts.length) + fileFields.length > MAX_FIELDS)
            return scanner.recordFieldLimit();
          if (usedBytes() > MAX_INPUT_BYTES) return;
          outBlocks.push({ type: "text", text });
        } else if (block.type === "file") {
          const { uri, mime, name } = block;
          if (
            typeof uri !== "string" ||
            typeof mime !== "string" ||
            (name !== undefined && typeof name !== "string")
          )
            return;
          const copy: {
            type: "file";
            uri: string;
            mime: string;
            name?: string;
          } = {
            type: "file",
            uri,
            mime,
            ...(name !== undefined && { name }),
          };
          fileBytes += Buffer.byteLength(mime) + 1;
          fileFields.push(mime);
          fileEdits.push(null);
          if (name !== undefined) {
            fileBytes += Buffer.byteLength(name) + 1;
            fileFields.push(name);
            fileEdits.push((value) => {
              copy.name = value;
            });
          }
          if (uri.startsWith("data:")) {
            const comma = uri.indexOf(",");
            const header = comma === -1 ? uri : uri.slice(0, comma);
            fileBytes += Buffer.byteLength(header) + 1;
            fileFields.push(header);
            fileEdits.push(null);
            if (blockFields(texts.length) + fileFields.length > MAX_FIELDS)
              return scanner.recordFieldLimit();
            const budget = MAX_INPUT_BYTES - usedBytes();
            if (budget < 0) return;
            const inline = decodeInlineText(uri, budget, mime);
            if (inline.kind === "text") {
              fileBytes += Buffer.byteLength(inline.text) + 1;
              fileFields.push(inline.text);
              fileEdits.push((value) => {
                copy.uri = `data:${inline.mime};base64,${Buffer.from(value).toString("base64")}`;
              });
            }
          } else {
            fileBytes += Buffer.byteLength(uri) + 1;
            fileFields.push(uri);
            fileEdits.push(null);
          }
          if (blockFields(texts.length) + fileFields.length > MAX_FIELDS)
            return scanner.recordFieldLimit();
          if (usedBytes() > MAX_INPUT_BYTES) return;
          outBlocks.push(copy);
        } else {
          // OpenCode's Tool.Content schema only allows "text" and "file".
          return;
        }
      }

      const reservedFields = blockFields(texts.length) + fileFields.length;
      const remaining = MAX_INPUT_BYTES - usedBytes();

      const { metadata } = original;
      const output: unknown = original.output;
      const hasExtra = metadata !== undefined || output !== undefined;
      // Drop oversized or non-plain metadata/output instead of withholding
      // already-screened content blocks.
      const extra = hasExtra
        ? resultSnapshot(
            {
              ...(metadata !== undefined && { metadata }),
              ...(output !== undefined && { output }),
            },
            remaining,
            reservedFields,
          )
        : { value: {}, fields: [] };
      const extraFields = extra?.fields ?? [];

      const { decision: result, related: screenedRelated } =
        await screenToolBlocks(
          scanner,
          texts,
          [...fileFields, ...extraFields],
          deadline,
        );
      if (result.kind === "failed") {
        // If only metadata/output needed scanning and failed, drop it
        // rather than withholding non-scannable media blocks.
        if (texts.length === 0 && fileFields.length === 0)
          event.result = { content: outBlocks };
        return;
      }
      for (let i = 0; i < fileFields.length; i++) {
        if (screenedRelated[i] !== fileFields[i]) {
          const edit = fileEdits[i]!;
          if (edit === null) return;
          edit(screenedRelated[i]!);
        }
      }
      let content: ContentBlock[];
      if (result.fields.length === textSlots.length) {
        for (let i = 0; i < textSlots.length; i++)
          outBlocks[textSlots[i]!] = { type: "text", text: result.fields[i]! };
        content = outBlocks;
      } else {
        // A secret spanned adjacent text blocks: keep the single redacted
        // joined text in the first text slot and preserve non-text blocks.
        const first = textSlots[0]!;
        const drop = new Set(textSlots.slice(1));
        outBlocks[first] = { type: "text", text: result.fields[0]! };
        content = outBlocks.filter((_, i) => !drop.has(i));
      }
      event.result =
        result.kind === "clean" && extra
          ? { content, ...extra.value }
          : { content };
    } catch {
      return;
    }
  });
}
