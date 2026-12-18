import type { Plugin } from "@opencode/plugin";
import { fileURLToPath } from "node:url";
import { createDiagnostics } from "../../diagnostics.ts";
import {
  createScanner,
  DEFAULT_TIMEOUT_MS,
  MAX_ATTACHMENTS,
} from "../scanner/service.ts";
import { MAX_INPUT_BYTES } from "../scanner/transport.ts";
import { inlineText } from "./attachment.ts";
import { registerToolScreening } from "./tools.ts";

// Resolve the matched helper from the installation, never from project options.
const binary = fileURLToPath(
  new URL("../../../bin/gategoblin-scanner", import.meta.url),
);

export default {
  id: "gategoblin",
  async setup(ctx) {
    const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
    try {
      // OpenCode publishes the plugin inventory only after setup completes.
      await registerToolScreening(ctx.tool, scanner, async () => {
        const { data } = await ctx.plugin.list();
        return (
          data.some(
            (p) => p.id === "gategoblin" && p.state.status === "active",
          ) && !data.some((p) => p.id === "opencode.tool.input.repair")
        );
      });
      await ctx.session.hook("prompt", async ({ prompt, metadata }) => {
        // OpenCode stores the edited draft and resolves references after this hook.
        const files = prompt.files ?? [];
        if (files.length > MAX_ATTACHMENTS)
          throw new Error(
            `Reduce the prompt to at most ${MAX_ATTACHMENTS} inline text files.`,
          );
        if (
          (metadata && Object.keys(metadata).length) ||
          prompt.agents?.length ||
          prompt.skills?.length ||
          files.some((file) => file.mention)
        )
          throw new Error(
            "Remove prompt metadata, agent references, skills and file mentions before submitting.",
          );
        if (files.some((file) => file.source?.type === "uri"))
          throw new Error(
            "Replace URI-backed sources with inline text attachments.",
          );

        // All fields share one admission budget, including time spent in the queue.
        const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
        let remaining = MAX_INPUT_BYTES;
        const fields: string[] = [];
        const edits: ((value: string) => void)[] = [];
        function add(text: string, edit: (value: string) => void) {
          remaining -= Buffer.byteLength(text) + (fields.length ? 1 : 0);
          if (remaining < 0)
            throw new Error("Reduce the prompt and its attachments to 8 MiB.");
          fields.push(text);
          edits.push(edit);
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
          add(inlineText(file.uri, remaining), (value) => {
            file.uri = `data:text/plain;base64,${Buffer.from(value).toString("base64")}`;
          });
        }
        const result = await scanner.screenFields(fields, {
          timeoutMs: deadline - performance.now(),
        });
        if (result.kind === "failed")
          throw new Error(
            "GateGoblin could not screen the prompt. Check the attachments and scanner and retry.",
          );
        for (const [i, value] of result.fields.entries())
          if (value !== fields[i]) edits[i]!(value);
      });
    } catch (error) {
      await scanner.close();
      throw error;
    }
    return () => scanner.close();
  },
} satisfies Plugin.Plugin;
