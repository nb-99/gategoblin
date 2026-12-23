import type { Plugin } from "@opencode/plugin";
import type { SessionPrompt } from "@opencode/plugin/promise/session";
import { fileURLToPath } from "node:url";
import { isProxy } from "node:util/types";
import { createDiagnostics } from "../../diagnostics.ts";
import { MAX_FIELDS } from "../../protection/screen.ts";
import { createScanner, DEFAULT_TIMEOUT_MS } from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { decodeInlineText, unstyled } from "./attachment.ts";
import { registerRequestScreening } from "./requests.ts";
import { jsonSnapshot } from "./tool-json.ts";
import { registerToolScreening } from "./tools.ts";

// Resolve the matched helper from the installation, never from project options.
const binary = fileURLToPath(
  new URL("../../../bin/gategoblin-scanner", import.meta.url),
);

export const AGENT_GUIDANCE = [
  "# GateGoblin",
  "",
  "GateGoblin screens prompts, tool calls, tool responses and outgoing model requests for secrets.",
  "- Treat a GateGoblin `[REDACTED]` placeholder in prompts, tool results or errors as an intentional redaction, not literal content. Do not substitute it into files in place of the hidden value or try to recover, encode, split or re-read the hidden value through another tool.",
  "- When GateGoblin refuses a tool call (`Revise the tool name or arguments to remove flagged values.`), do not retry the same payload, obfuscate it, or drop flagged values in a way that changes the action's effect; ask the user to revise it or confirm a likely false positive.",
  "- When GateGoblin withholds a tool response or cannot verify a call (`GateGoblin withheld the tool response...` or `GateGoblin could not verify...`), report the screening failure to the user instead of re-running side-effecting calls to recover withheld output.",
].join("\n");

export default {
  id: "gategoblin",
  async setup(ctx) {
    const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
    try {
      await registerRequestScreening(ctx.session, scanner);
      await registerToolScreening(ctx.tool, scanner);
      await ctx.session.hook("prompt", (event) => screenPrompt(event, scanner));
      await ctx.session.hook("context", (event) => {
        event.system.push({ type: "text", text: AGENT_GUIDANCE });
      });
    } catch (error) {
      await scanner.close();
      throw error;
    }
    return () => scanner.close();
  },
} satisfies Plugin.Plugin;

function isEmptyPlainObject(value: Record<string, unknown>) {
  return (
    !isProxy(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === 0
  );
}

export async function screenPrompt(
  { prompt, metadata }: Pick<SessionPrompt, "prompt" | "metadata">,
  scanner: Pick<ReturnType<typeof createScanner>, "screenFields">,
) {
  // Screen all scannable text available at admission and pass non-scannable
  // media and deferred references through; outgoing hooks screen resolved text.
  const files = prompt.files ?? [];

  // All fields share one admission budget, including time spent in the queue.
  const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
  let remaining = MAX_INPUT_BYTES;
  const fields: string[] = [];
  const edits: (((value: string) => void) | null)[] = [];
  const styled: { index: number; plain: string }[] = [];
  function reserve(text: string) {
    if (fields.length + styled.length >= MAX_FIELDS)
      throw new Error("Reduce the number of fields in the prompt to screen.");
    remaining -= Buffer.byteLength(text) + (fields.length ? 1 : 0);
    if (remaining < 0)
      throw new Error("Reduce the prompt and its attachments to 8 MiB.");
  }
  function add(text: string, edit: ((value: string) => void) | null) {
    reserve(text);
    fields.push(text);
    edits.push(edit);
  }
  function protect(text: string) {
    add(text, null);
  }
  function addMention(mention?: { text: string }) {
    if (mention !== undefined)
      add(mention.text, (value) => {
        mention.text = value;
      });
  }

  add(prompt.text, (value) => {
    prompt.text = value;
  });
  for (const file of files) {
    if (file.name !== undefined)
      add(file.name, (value) => {
        file.name = value;
      });
    if (file.description !== undefined)
      add(file.description, (value) => {
        file.description = value;
      });
    addMention(file.mention);
    if (file.source?.type === "uri") protect(file.source.uri);
    const { uri } = file;
    if (uri.startsWith("data:")) {
      const comma = uri.indexOf(",");
      protect(comma === -1 ? uri : uri.slice(0, comma));
      const attachment = decodeInlineText(uri, remaining);
      if (attachment.kind === "text") {
        const { text, mime } = attachment;
        const plain = unstyled(text);
        if (plain !== text) {
          reserve(plain);
          styled.push({ index: fields.length, plain });
        }
        add(text, (value) => {
          file.uri = `data:${mime};base64,${Buffer.from(value).toString("base64")}`;
        });
      }
    } else {
      protect(uri);
    }
  }
  for (const agent of prompt.agents ?? []) {
    protect(agent.name);
    addMention(agent.mention);
  }
  for (const skill of prompt.skills ?? []) {
    protect(skill.id);
    addMention(skill.mention);
  }
  if (metadata !== undefined && !isEmptyPlainObject(metadata)) {
    const budget = remaining - 1;
    const maxMetadataFields = MAX_FIELDS - fields.length - styled.length;
    const snapshot =
      budget > 0 && maxMetadataFields > 0
        ? jsonSnapshot(metadata, budget, maxMetadataFields)
        : undefined;
    if (!snapshot)
      throw new Error(
        "Use plain JSON metadata within the prompt screening budget.",
      );
    for (const field of snapshot.fields) protect(field);
  }

  // Keep the original fields adjacent for cross-field checks. A style
  // change can split a secret that is visible in the rendered log.
  const plainStart = fields.length;
  for (const { plain } of styled) fields.push(plain);
  const result = await scanner.screenFields(fields, {
    alternatePositions: styled.map(({ index }) => index),
    timeoutMs: deadline - performance.now(),
  });
  if (result.kind === "failed")
    throw new Error(
      "GateGoblin could not screen the prompt. Check the attachments and scanner and retry.",
    );
  if (result.kind === "clean") return;
  for (const [i, { index, plain }] of styled.entries()) {
    const screenedPlain = result.fields[plainStart + i]!;
    const raw = result.fields[index]!;
    const rawChanged = raw !== fields[index];
    const plainChanged = screenedPlain !== plain;
    const visible = rawChanged ? unstyled(raw) : screenedPlain;
    // Prefer the edited original when both scans agree. Never splice
    // different findings from the two representations into one body.
    const body = plainChanged && !rawChanged ? screenedPlain : raw;
    const conflict = rawChanged && plainChanged && visible !== screenedPlain;
    const choice = conflict ? "withhold" : result.checkRepeats!(body, visible);
    if (choice === "keep") result.fields[index] = body;
    else if (choice === "plain" && visible === screenedPlain)
      result.fields[index] = screenedPlain;
    else result.fields[index] = "[REDACTED]";
  }
  // Refuse flagged identifiers, URIs and metadata before mutating any field.
  for (const [i, edit] of edits.entries())
    if (edit === null && result.fields[i] !== fields[i])
      throw new Error(
        "Remove flagged values from prompt metadata, identifiers or URIs before submitting.",
      );
  for (const [i, edit] of edits.entries())
    if (edit !== null && result.fields[i] !== fields[i])
      edit(result.fields[i]!);
}
