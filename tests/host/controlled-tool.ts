import type { Plugin } from "@opencode/plugin";
import { failureReport } from "../property-failure.ts";

// Bundled into the isolated installation. Only the tool receives the fixture
// credential. The model supplies the record ID, never the authentication.
export default {
  id: "fixture.records",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "lookup",
        description: "Look up a test record",
        options: { codemode: false },
        input: {
          type: "object",
          properties: { recordId: { type: "string" } },
          required: ["recordId"],
          additionalProperties: false,
        },
        async execute(input: unknown) {
          const auth = process.env.FIXTURE_AUTH!;
          const response = await fetch(process.env.FIXTURE_ENDPOINT!, {
            method: "POST",
            body: JSON.stringify(input),
            headers: { authorization: `Bearer ${auth}` },
            redirect: "error",
          });
          const text = await response.text();
          if (!response.ok) throw new Error(text);
          if (text === "Run property")
            return { content: await failureReport(auth) };
          if (text.startsWith("echo: "))
            return {
              content: text,
              metadata: { command: `token = "${text.slice(6)}"` },
            };
          if (text === "Available")
            return { content: text, metadata: { count: 1 } };
          const split = text.includes(auth)
            ? text.indexOf(auth) + 2
            : text.indexOf(" ") + 1;
          return {
            content: [text.slice(0, split), text.slice(split)].map((text) => ({
              type: "text" as const,
              text,
            })),
            metadata: { detail: auth },
          };
        },
      });
    });
  },
} satisfies Plugin.Plugin;
