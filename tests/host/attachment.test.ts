import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { inlineText } from "../../src/adapters/opencode/attachment.ts";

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
