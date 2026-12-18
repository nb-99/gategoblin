import { record } from "./server.ts";

export function reply(read: boolean) {
  const delta = read
    ? {
        tool_calls: [
          {
            index: 0,
            id: "read_sample",
            type: "function",
            function: {
              name: "read",
              arguments: JSON.stringify({ path: "sample.txt" }),
            },
          },
        ],
      }
    : { content: "Done" };
  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "chat", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(
    chunk({ role: "assistant", ...delta }, null) +
      chunk({}, read ? "tool_calls" : "stop") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

export function containsText(content: unknown, expected: string) {
  if (typeof content === "string") return content.includes(expected);
  return (
    Array.isArray(content) &&
    content.some(
      (part: unknown) =>
        record(part) &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.includes(expected),
    )
  );
}
