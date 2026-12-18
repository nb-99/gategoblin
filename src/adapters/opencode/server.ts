import type { Plugin } from "@opencode/plugin";
import { fileURLToPath } from "node:url";
import { createDiagnostics } from "../../diagnostics.ts";
import { createScanner } from "../scanner/service.ts";

// Resolve the matched helper from the installation, never from project options.
const binary = fileURLToPath(
  new URL("../../../bin/gategoblin-scanner", import.meta.url),
);

export default {
  id: "gategoblin",
  async setup(ctx) {
    const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
    try {
      await ctx.session.hook("prompt", async ({ prompt }) => {
        // OpenCode resolves attachments after this hook. Only plain text has
        // a verified admission path so far.
        if (
          prompt.files?.length ||
          prompt.agents?.length ||
          prompt.skills?.length
        )
          throw new Error(
            "GateGoblin cannot screen attachments yet. Send plain text.",
          );
        const result = await scanner.screen("content", [prompt.text]);
        if (result.kind !== "clean" && result.kind !== "redacted")
          throw new Error(
            "GateGoblin could not screen the prompt. Check the scanner and retry.",
          );
        prompt.text = result.text;
      });
    } catch (error) {
      await scanner.close();
      throw error;
    }
    return () => scanner.close();
  },
} satisfies Plugin.Plugin;
