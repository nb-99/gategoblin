import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { inlineText } from "../../src/adapters/opencode/attachment.ts";
import { screenPrompt } from "../../src/adapters/opencode/server.ts";
import { MAX_INPUT_BYTES } from "../../src/adapters/scanner/transport.ts";

test("admission reserves both styled views before decoding another file or submitting", async () => {
  let submissions = 0;
  const scanner = {
    screenFields(fields: readonly string[]) {
      submissions++;
      return Promise.resolve({ kind: "clean" as const, fields: [...fields] });
    },
  };
  // One prompt byte, two separators and five styling bytes leave two equal bodies.
  const file = {
    uri: "data:text/plain,\x1b[31m" + "x".repeat((MAX_INPUT_BYTES - 8) / 2),
  };
  await screenPrompt({ prompt: { text: "x", files: [file] } }, scanner);
  expect(submissions).toBe(1);
  let reads = 0;
  const later = {
    get uri() {
      reads++;
      return "data:text/plain,unused";
    },
  };
  const error = await screenPrompt(
    { prompt: { text: "xx", files: [file, later] } },
    scanner,
  ).catch((failure: unknown) => failure);
  expect(error instanceof Error && error.message.includes("8 MiB")).toBeTrue();
  expect(reads).toBe(0);
  expect(submissions).toBe(1);
});

test("the text check counts styling controls against UTF-8 bytes", () => {
  const resets = "\x1b[m".repeat(6);
  const body = resets + "é";
  expect(inlineText(`data:text/plain,${body}`, 20).text).toBe(body);
  expect(() => inlineText(`data:text/plain,${resets}x`, 20)).toThrow("styling");
});

test("the decoded UTF-8 byte budget applies to raw, mixed and base64 text", async () => {
  await fc.assert(
    fc.property(fc.string({ unit: "grapheme" }), (value) => {
      const text = `café 🗝 ${value}`;
      const bytes = Buffer.byteLength(text);
      for (const uri of [
        `data:text/plain,${text.replaceAll("%", "%25")}`,
        `data:text/plain,café ${encodeURIComponent(`🗝 ${value}`)}`,
        `data:text/plain;charset=utf-8;base64,${Buffer.from(text).toString("base64")}`,
      ]) {
        const body = inlineText(uri, bytes);
        if (body.text !== text || body.plain !== text) return false;
        expect(() => inlineText(uri, bytes - 1)).toThrow();
      }
      return true;
    }),
  );
});
