import type { Plugin } from "@opencode/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import type { FieldDecision } from "../scanner/findings.ts";
import {
  type createScanner,
  DEFAULT_TIMEOUT_MS,
  MAX_FIELDS,
} from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { jsonSnapshot, MAX_JSON_VALUES } from "./tool-json.ts";

type Scanner = Pick<
  ReturnType<typeof createScanner>,
  "screenFields" | "screenArguments"
>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Effect can silently strip excess keys when decoding JSON Schema. Check
// the bounded snapshot against explicit property and item declarations.
// Leave required fields and value constraints to the host.
const jsonKeywords = new Set([
  "$schema",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
]);

const unverified = "GateGoblin cannot verify this tool's input schema.";
const undeclared =
  "Use a tool that declares all requested arguments. Do not drop safety options.";

function jsonProblem(schema: unknown, value: unknown): string | undefined {
  if (
    !record(schema) ||
    Object.keys(schema).some((key) => !jsonKeywords.has(key))
  )
    return unverified;
  if (record(value)) {
    const properties = schema.properties;
    if (
      schema.type !== "object" ||
      (schema.additionalProperties !== undefined &&
        typeof schema.additionalProperties !== "boolean")
    )
      return unverified;
    for (const key of Object.keys(value)) {
      if (key === "__proto__") return unverified;
      if (!record(properties) || !Object.hasOwn(properties, key))
        return undeclared;
      const problem = jsonProblem(properties[key], value[key]);
      if (problem) return problem;
    }
    return;
  }
  if (Array.isArray(value)) {
    const items = schema.items;
    if (schema.type !== "array" || !record(items)) return unverified;
    for (const item of value) {
      const problem = jsonProblem(items, item);
      if (problem) return problem;
    }
    return;
  }
  if (schema.type === "integer" && Number.isInteger(value)) return;
  if (schema.type !== (value === null ? "null" : typeof value))
    return unverified;
  return undefined;
}

// Match Effect 4.1.0 Schema.isSchema, including inherited brands on structs.
const effectSchema = "~effect/Schema/Schema";

// OpenCode 2.5.0 decodes after execute.before. Standard Schema validators and
// Effect codecs can construct new arguments. Permit declarative JSON Schema
// and the flat, validation-only Effect structs used by read, write and edit.
function schemaProblem(schema: unknown, input: unknown) {
  if (
    !record(input) ||
    (!record(schema) && typeof schema !== "function") ||
    "~standard" in schema
  )
    return unverified;
  if (!(effectSchema in schema) || schema[effectSchema] !== effectSchema)
    return jsonProblem(schema, input);
  if (!("ast" in schema)) return unverified;
  const ast: unknown = schema.ast;
  if (
    !record(ast) ||
    ast._tag !== "Objects" ||
    ast.encoding !== undefined ||
    ast.checks !== undefined ||
    ast.context !== undefined ||
    !Array.isArray(ast.indexSignatures) ||
    ast.indexSignatures.length ||
    !Array.isArray(ast.propertySignatures)
  )
    return unverified;
  const names = new Set<string>();
  for (const field of ast.propertySignatures as unknown[]) {
    if (!record(field) || typeof field.name !== "string" || !record(field.type))
      return unverified;
    const type = field.type;
    if (
      type.encoding !== undefined ||
      (type._tag !== "String" &&
        type._tag !== "Boolean" &&
        type._tag !== "Number")
    )
      return unverified;
    if (
      type.context !== undefined &&
      (!record(type.context) || type.context.constructorDefault !== undefined)
    )
      return unverified;
    names.add(field.name);
  }
  for (const key of Object.keys(input)) {
    if (key === "__proto__") return unverified;
    if (!names.has(key)) return undeclared;
  }
  return undefined;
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
  if (!count || count + related.length + (count > 1 ? 1 : 0) > MAX_FIELDS)
    return { kind: "failed" };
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
  repairDisabled: () => Promise<boolean>,
) {
  async function checkCall(event: ToolHooks["execute.before"]) {
    const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
    if (event.codemode) return "Use a direct tool call instead of Code Mode.";
    if (!event.info || event.info.name !== event.tool)
      return "Use the registered tool name and definition.";
    const input = jsonSnapshot(event.input);
    if (!input)
      return `Use plain JSON with at most ${MAX_JSON_VALUES} values and ${MAX_FIELDS - 1} distinct nonempty keys and strings. Limit the combined JSON and decoded text to 8 MiB.`;
    const problem = schemaProblem(event.info.input, input.value);
    if (problem) return problem;
    // The built-in repair hook runs first and can remove a dry-run flag.
    if (!(await repairDisabled().catch(() => false)))
      return "GateGoblin requires disabling opencode.tool.input.repair before tool execution.";
    const checked = await scanner.screenArguments(input.fields, {
      timeoutMs: deadline - performance.now(),
    });
    if (checked.kind !== "clean")
      return checked.kind === "withheld"
        ? "Revise the tool arguments to remove flagged values."
        : "GateGoblin could not verify the tool arguments. Check the scanner and revise the request.";
    event.input = input.value;
    return undefined;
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
            : jsonSnapshot({ metadata }, remaining - 1)?.fields;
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
      if (!blocks || blocks.length > MAX_FIELDS) return;
      const texts: string[] = [];
      for (const block of blocks) {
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
          : jsonSnapshot(
              {
                ...(metadata !== undefined && { metadata }),
                ...(output !== undefined && { output }),
              },
              remaining - 1,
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
