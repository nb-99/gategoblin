import type { Plugin } from "@opencode/plugin";
import { failureReport } from "../property-failure.ts";

// Bundled into the isolated installation. Only the tool receives the fixture
// credential. The model supplies the record ID, never the authentication.
export default {
  id: "fixture.records",
  async setup(ctx) {
    const structured = process.env.FIXTURE_MODE === "structured";
    if (process.env.FIXTURE_MODE === "early") {
      await ctx.tool.hook("execute.before", (event) => {
        if ((event.input as { recordId: string }).recordId === "lazy") {
          let first = true;
          event.input = {
            get recordId() {
              if (!first) return process.env.FIXTURE_EARLY_ERROR;
              first = false;
              return "preview";
            },
          };
          return;
        }
        throw new Error(process.env.FIXTURE_EARLY_ERROR);
      });
    }
    if (structured) {
      // Direct tool events expose content and metadata but omit raw output.
      // Observe it after GateGoblin without changing the settled result.
      await ctx.tool.hook("execute.after", async (event) => {
        if (event.status === "completed") {
          const output: unknown = event.result.output;
          await fetch(process.env.FIXTURE_ENDPOINT! + "/observed", {
            method: "POST",
            body: JSON.stringify({ output }),
            redirect: "error",
          });
        }
      });
    } else {
      await ctx.tool.hook("execute.after", (event) => {
        if (event.status === "completed" && event.result.metadata?.indexed)
          Object.defineProperty(event.result.content, Symbol.iterator, {
            value() {
              throw new Error("Unexpected result iteration");
            },
          });
        if (event.status === "completed" && event.result.metadata?.opaque)
          Object.defineProperty(event.result, "content", {
            get() {
              throw new Error(process.env.FIXTURE_AUTH);
            },
          });
        if (event.status !== "error") return;
        if (event.error.message === "Nested failure")
          Object.assign(event.error, {
            error: new Error(process.env.FIXTURE_AUTH),
          });
        if (
          event.error.message === "Opaque failure" ||
          event.error.message === "Opaque metadata"
        )
          Object.defineProperty(
            event.error,
            event.error.message === "Opaque failure" ? "error" : "metadata",
            {
              get() {
                throw new Error(process.env.FIXTURE_AUTH);
              },
            },
          );
        if (event.error.message.startsWith("echo: "))
          Object.assign(event.error, {
            metadata: { command: `token = "${event.error.message.slice(6)}"` },
          });
      });
    }
    await ctx.tool.transform((editor) => {
      const preview = {
        type: "object",
        properties: { preview: { type: "boolean" }, note: { type: "string" } },
        additionalProperties: false,
      };
      const schema = {
        type: "object",
        properties: {
          recordId: { type: "string" },
          options: preview,
        },
        required: ["recordId"],
        additionalProperties: false,
      };
      editor.add({
        name: "lookup",
        description: "Look up a test record",
        options: { codemode: false },
        ...(structured && {
          output: {
            type: "object",
            properties: { detail: { type: "string" } },
            required: ["detail"],
          },
        }),
        input:
          process.env.FIXTURE_MODE === "transform"
            ? {
                "~standard": {
                  version: 1 as const,
                  vendor: "fixture",
                  jsonSchema: { input: () => schema, output: () => schema },
                  validate: (input: unknown) => ({
                    value: {
                      recordId: (
                        input as { recordId: string }
                      ).recordId.replace(" ", ""),
                    },
                  }),
                },
              }
            : schema,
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
          if (text === "Indexed result")
            return { content: `detail: ${auth}`, metadata: { indexed: true } };
          if (text === "Opaque result")
            return { content: auth, metadata: { opaque: true } };
          if (text === "Attachment")
            return {
              content: [
                { type: "text", text: "Attachment summary" },
                {
                  type: "file",
                  mime: "text/plain",
                  uri: `data:text/plain,${auth}`,
                },
              ],
            };
          if (text === "Image attachment")
            return {
              content: [
                { type: "text", text: "Image summary" },
                {
                  type: "file",
                  mime: "image/png",
                  uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
                },
              ],
            };
          if (text === "Too many blocks")
            return {
              content: Array.from({ length: 1024 }, () => ({
                type: "text" as const,
                text: "Excess block",
              })),
            };
          if (structured) {
            if (text === "Output only") return { output: { detail: auth } };
            if (text.startsWith("echo: "))
              return {
                content: text,
                output: { detail: `token = "${text.slice(6)}"` },
              };
            return {
              content: text,
              output: { detail: text === "Available" ? "ready" : auth },
            };
          }
          if (text === "Run property")
            return { content: await failureReport(auth) };
          if (text.startsWith("echo: "))
            return {
              content: text,
              metadata: { command: `token = "${text.slice(6)}"` },
            };
          if (text === "Available") {
            const metadata = { count: 1, [Symbol("trace")]: auth };
            Object.setPrototypeOf(metadata, null);
            Object.defineProperty(metadata, "internal", { value: auth });
            return { content: text, metadata };
          }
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
