import { record } from "./server.ts";

export function reply(read: boolean) {
  return completion(
    read
      ? { name: "read", id: "read_sample", input: { path: "sample.txt" } }
      : undefined,
  );
}

export function completion(call?: {
  name: string;
  id: string;
  input: object | string;
  reply?: string[];
}) {
  const delta = call
    ? {
        tool_calls: [
          {
            index: 0,
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments:
                typeof call.input === "string"
                  ? call.input
                  : JSON.stringify(call.input),
            },
          },
        ],
      }
    : { content: "Done" };
  const text = (call?.reply ?? []).map((content) => ({ content }));
  return stream([...text, delta], call ? "tool_calls" : "stop");
}

export function stream(deltas: object[], finish = "stop") {
  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "chat", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(
    deltas
      .map((delta, i) =>
        chunk(i ? delta : { role: "assistant", ...delta }, null),
      )
      .join("") +
      chunk({}, finish) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

export const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export function responseEvents(text: string, n: number) {
  const response = { id: `resp_${n}` };
  const item = {
    id: `msg_${n}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
  };
  const ref = { output_index: 0, item_id: item.id };
  return [
    { type: "response.created", response },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", ...ref, delta: text },
    { type: "response.output_text.done", ...ref, text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, content: [{ type: "output_text", text }] },
    },
    { type: "response.completed", response },
  ];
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
