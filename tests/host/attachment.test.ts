import type { SessionPrompt } from "@opencode/plugin/promise/session";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { decodeInlineText } from "../../src/adapters/opencode/attachment.ts";
import { screenPrompt } from "../../src/adapters/opencode/server.ts";
import { MAX_INPUT_BYTES } from "../../src/adapters/scanner/transport.ts";
import { PNG_1X1_BASE64 } from "./provider.ts";

type SkillID = NonNullable<SessionPrompt["prompt"]["skills"]>[number]["id"];
const skillID = (id: string) => id as SkillID;

test("admission reserves both styled views before decoding another file or submitting", async () => {
  let submissions = 0;
  const scanner = {
    screenFields(fields: readonly string[]) {
      submissions++;
      return Promise.resolve({ kind: "clean" as const, fields: [...fields] });
    },
  };
  // One prompt byte, 15 header bytes, three separators and five styling bytes leave two equal bodies.
  const file = {
    uri: "data:text/plain,\x1b[31m" + "x".repeat((MAX_INPUT_BYTES - 24) / 2),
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

test("the decoded UTF-8 byte budget applies to raw, mixed and base64 inline text", async () => {
  await fc.assert(
    fc.property(fc.string({ unit: "grapheme" }), (value) => {
      const text = `café 🗝 ${value}`;
      if (text.includes("\0")) return true;
      const bytes = Buffer.byteLength(text);
      for (const uri of [
        `data:text/plain,${text.replaceAll("%", "%25")}`,
        `data:text/plain,café ${encodeURIComponent(`🗝 ${value}`)}`,
        `data:text/plain;charset=utf-8;base64,${Buffer.from(text).toString("base64")}`,
        `data:,${encodeURIComponent(text)}`,
      ]) {
        const body = decodeInlineText(uri, bytes);
        if (body.kind !== "text" || body.text !== text) return false;
        expect(() => decodeInlineText(uri, bytes - 1)).toThrow("8 MiB");
      }
      return true;
    }),
  );
});

test("decodeInlineText screens declared text and passes non-scannable media and binary through", () => {
  expect(
    decodeInlineText(`data:image/png;base64,${PNG_1X1_BASE64}`, 64),
  ).toEqual({ kind: "passthrough" });
  expect(
    decodeInlineText(
      `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n").toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "passthrough" });
  expect(
    decodeInlineText("data:application/octet-stream;base64,/w==", 64),
  ).toEqual({ kind: "passthrough" });
  expect(
    decodeInlineText(
      `data:application/octet-stream;base64,${Buffer.from("KEY=val\n").toString("base64")}`,
      64,
    ),
  ).toEqual({
    kind: "text",
    text: "KEY=val\n",
    mime: "application/octet-stream",
  });
  // Oversized application/octet-stream passes through rather than throwing.
  expect(
    decodeInlineText(
      `data:application/octet-stream;base64,${Buffer.from("x".repeat(128)).toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "passthrough" });
  // Fallback MIME parameters are stripped before checking SCANNABLE_MIME.
  expect(
    decodeInlineText(
      `data:;base64,${Buffer.from('{"a":1}').toString("base64")}`,
      64,
      "application/json; charset=utf-8",
    ),
  ).toEqual({ kind: "text", text: '{"a":1}', mime: "application/json" });
  // Non-UTF-8 or NUL-containing data:text/plain is non-scannable binary and passes through,
  // while readable text with stray '%' stays decoded and scannable.
  expect(decodeInlineText("data:text/plain;base64,/w==", 64)).toEqual({
    kind: "passthrough",
  });
  expect(decodeInlineText("data:text/plain,%FF", 64)).toEqual({
    kind: "passthrough",
  });
  expect(decodeInlineText("data:text/plain,%00binary", 64)).toEqual({
    kind: "passthrough",
  });
  expect(decodeInlineText("data:text/plain,usage 100% ok", 64)).toEqual({
    kind: "text",
    text: "usage 100% ok",
    mime: "text/plain",
  });
  // Structured text MIME subtypes (JSON, YAML, XML) are decoded as text,
  // while non-text media (including SVG and archives) pass through untouched.
  const styled = decodeInlineText(
    `data:text/markdown;base64,${Buffer.from("\x1b[31m# Title\x1b[0m").toString("base64")}`,
    64,
  );
  expect(styled).toEqual({
    kind: "text",
    text: "\x1b[31m# Title\x1b[0m",
    mime: "text/markdown",
  });
  expect(
    decodeInlineText(
      `data:application/json;base64,${Buffer.from('{"a":1}').toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "text", text: '{"a":1}', mime: "application/json" });
  expect(
    decodeInlineText(
      `data:application/x-yaml;base64,${Buffer.from("key: val\n").toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "text", text: "key: val\n", mime: "application/x-yaml" });
  expect(
    decodeInlineText(
      `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "passthrough" });
  expect(decodeInlineText("data:application/zip;base64,UEsFBg==", 64)).toEqual({
    kind: "passthrough",
  });
});

test("screenPrompt screens references, mentions, skills, agents and plain JSON metadata", async () => {
  const seen: string[][] = [];
  const scanner = {
    screenFields(fields: readonly string[]) {
      seen.push([...fields]);
      const redacted = fields.map((field) =>
        field.replaceAll("SECRET_VALUE", "[REDACTED]"),
      );
      const changed = redacted.some((field, i) => field !== fields[i]);
      return Promise.resolve(
        changed
          ? { kind: "redacted" as const, fields: redacted }
          : { kind: "clean" as const, fields: redacted },
      );
    },
  };

  const cleanEvent = {
    prompt: {
      text: "Inspect @sample.txt and @explore with /lint",
      files: [
        {
          uri: "file:///tmp/sample.txt?start=1&end=5",
          source: { type: "uri" as const, uri: "file:///tmp/sample.txt" },
          name: "sample.txt",
          mention: { start: 8, end: 19, text: "@sample.txt" },
        },
        {
          uri: `data:image/png;base64,${PNG_1X1_BASE64}`,
          name: "shot.png",
        },
        {
          uri: `media:${"a".repeat(64)}`,
          name: "stored.png",
        },
        {
          uri: "https://example.com/public.txt",
          name: "remote.txt",
        },
      ],
      agents: [
        { name: "explore", mention: { start: 24, end: 32, text: "@explore" } },
      ],
      skills: [
        { id: skillID("lint"), mention: { start: 38, end: 43, text: "/lint" } },
      ],
    },
    metadata: { source: "tui", nested: { count: 1 } },
  };
  await screenPrompt(cleanEvent, scanner);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain("file:///tmp/sample.txt?start=1&end=5");
  expect(seen[0]).toContain("https://example.com/public.txt");
  expect(seen[0]).toContain("explore");
  expect(seen[0]).toContain("lint");
  expect(seen[0]).toContain("tui");

  // Mention text is redacted in place without blocking clean identifiers.
  const mentionEvent = {
    prompt: {
      text: "Check SECRET_VALUE",
      files: [
        {
          uri: "file:///tmp/clean.txt",
          mention: { start: 0, end: 10, text: "@SECRET_VALUE" },
        },
      ],
      agents: [
        {
          name: "build",
          mention: { start: 0, end: 5, text: "@SECRET_VALUE" },
        },
      ],
      skills: [
        {
          id: skillID("clean-skill"),
          mention: { start: 0, end: 5, text: "/SECRET_VALUE" },
        },
      ],
    },
  };
  await screenPrompt(mentionEvent, scanner);
  expect(mentionEvent.prompt.text).toBe("Check [REDACTED]");
  expect(mentionEvent.prompt.files[0]!.mention.text).toBe("@[REDACTED]");
  expect(mentionEvent.prompt.agents[0]!.mention.text).toBe("@[REDACTED]");
  expect(mentionEvent.prompt.skills[0]!.mention.text).toBe("/[REDACTED]");

  // Flagged identifiers, URIs and metadata are refused without mutating prompt.text.
  const blockedCases: Pick<SessionPrompt, "prompt" | "metadata">[] = [
    {
      prompt: {
        text: "SECRET_VALUE",
        files: [{ uri: "file:///tmp/SECRET_VALUE.txt" }],
      },
    },
    {
      prompt: {
        text: "SECRET_VALUE",
        files: [{ uri: "https://example.com/SECRET_VALUE" }],
      },
    },
    {
      prompt: {
        text: "SECRET_VALUE",
        files: [
          {
            uri: "data:text/plain,ok",
            source: { type: "uri" as const, uri: "file:///SECRET_VALUE" },
          },
        ],
      },
    },
    {
      prompt: { text: "SECRET_VALUE", agents: [{ name: "SECRET_VALUE" }] },
    },
    {
      prompt: {
        text: "SECRET_VALUE",
        skills: [{ id: skillID("SECRET_VALUE") }],
      },
    },
    {
      prompt: {
        text: "SECRET_VALUE",
        files: [{ uri: "data:text/plain;name=SECRET_VALUE,hello" }],
      },
    },
    {
      prompt: {
        text: "SECRET_VALUE",
        files: [{ uri: "data:application/x-SECRET_VALUE;base64,/w==" }],
      },
    },
    {
      prompt: { text: "SECRET_VALUE" },
      metadata: { token: "SECRET_VALUE" },
    },
  ];
  for (const blocked of blockedCases) {
    const error = await screenPrompt(blocked, scanner).catch(
      (failure: unknown) => failure,
    );
    expect(
      error instanceof Error && error.message.includes("Remove flagged values"),
    ).toBeTrue();
    expect(blocked.prompt.text).toBe("SECRET_VALUE");
  }

  // Non-plain metadata is rejected before scanning.
  const before = seen.length;
  const invalid: Pick<SessionPrompt, "prompt" | "metadata"> = {
    prompt: { text: "ok" },
    metadata: {
      get sneaky() {
        return "SECRET_VALUE";
      },
    },
  };
  const error = await screenPrompt(invalid, scanner).catch(
    (failure: unknown) => failure,
  );
  expect(
    error instanceof Error && error.message.includes("plain JSON metadata"),
  ).toBeTrue();
  expect(seen.length).toBe(before);
});
