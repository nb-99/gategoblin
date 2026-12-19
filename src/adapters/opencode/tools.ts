import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { isProxy } from "node:util/types";
import { MAX_FIELDS } from "../../protection/screen.ts";
import type { FieldDecision } from "../scanner/findings.ts";
import { type createScanner, DEFAULT_TIMEOUT_MS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { jsonSnapshot, MAX_JSON_VALUES } from "./tool-json.ts";

type Scanner = Pick<
  ReturnType<typeof createScanner>,
  "screenFields" | "screenArguments" | "recordFieldLimit"
>;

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

// HTTP delivery uses LF separators. Clients can also concatenate the blocks
// directly. Include both views and any structured fields in one repeat scan.
export async function screenBlocks(
  scanner: Scanner,
  blocks: readonly string[],
  related: readonly string[] = [],
  deadline = performance.now() + DEFAULT_TIMEOUT_MS,
): Promise<FieldDecision> {
  const count = blocks.length;
  if (!count) return { kind: "failed" };
  if (blockFields(count) + related.length > MAX_FIELDS) {
    scanner.recordFieldLimit();
    return { kind: "failed" };
  }
  const fields = [...blocks];
  if (count > 1) fields.push(blocks.join(""));
  const result = await scanner.screenFields([...fields, ...related], {
    timeoutMs: deadline - performance.now(),
  });
  if (result.kind === "failed") return result;
  const texts = result.fields.slice(0, count);
  if (count > 1) {
    const joined = result.fields[count]!;
    if (texts.some((text, i) => text !== fields[i])) {
      if (texts.join("") !== joined) return { kind: "failed" };
    } else if (joined !== fields[count])
      return { kind: "redacted", fields: [joined] };
  }
  return { kind: result.kind, fields: texts };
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

// OpenCode 2.5.0 classifies refusals with instanceof against private classes.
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
    return jsonSnapshot(
      value,
      remaining - 1,
      MAX_FIELDS - reserved,
      scanner.recordFieldLimit,
      "terminal",
    );
  }

  async function checkCall(event: ToolHooks["execute.before"]) {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    if (event.codemode) return "Use a direct tool call instead of Code Mode.";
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
        const related =
          metadata === undefined
            ? []
            : resultSnapshot({ metadata }, remaining)?.fields;
        if (!related) return;
        const result = await screenBlocks(scanner, texts, related, deadline);
        if (result.kind !== "failed")
          failure.error = screenedError(result.fields[0]!, prototype);
        return;
      }

      const original = event.result;
      event.result = { content: withheld };
      const raw = original.content;
      const blocks =
        typeof raw === "string" ? [{ type: "text" as const, text: raw }] : raw;
      if (!blocks || isProxy(blocks)) return;
      // An earlier hook's iterator need not respect the array length.
      const count = Array.isArray(blocks) ? blocks.length : 0;
      if (!count) return;
      // Multiple blocks also require a field for their concatenation.
      if (blockFields(count) > MAX_FIELDS) return scanner.recordFieldLimit();
      const texts: string[] = [];
      for (let i = 0; i < count; i++) {
        const block = blocks[i];
        if (block?.type !== "text") return;
        const text = block.text;
        if (typeof text !== "string") return;
        texts.push(text);
      }
      const remaining = remainingBytes(texts);
      if (remaining < 0) return;
      const { metadata } = original;
      const output: unknown = original.output;
      const extra =
        metadata === undefined && output === undefined
          ? { value: {}, fields: [] }
          : resultSnapshot(
              {
                ...(metadata !== undefined && { metadata }),
                ...(output !== undefined && { output }),
              },
              remaining,
              blockFields(count),
            );
      if (!extra) return;
      const result = await screenBlocks(scanner, texts, extra.fields, deadline);
      if (result.kind === "failed") return;
      const content = result.fields.map((text) => ({
        type: "text" as const,
        text,
      }));
      event.result =
        result.kind === "clean" ? { content, ...extra.value } : { content };
    } catch {
      return;
    }
  });
}
