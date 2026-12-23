import type { SessionPrompt } from "@opencode/plugin/promise/session";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { inspectDataAttachment } from "../../src/adapters/opencode/attachment.ts";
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
  const result = inspectDataAttachment(`data:text/plain,${body}`, 20);
  expect(result).toEqual({ kind: "text", text: body, plain: "é" });
  expect(() => inspectDataAttachment(`data:text/plain,${resets}x`, 20)).toThrow(
    "styling",
  );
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
        const body = inspectDataAttachment(uri, bytes);
        if (body.kind !== "text" || body.text !== text || body.plain !== text)
          return false;
        expect(() => inspectDataAttachment(uri, bytes - 1)).toThrow();
      }
      return true;
    }),
  );
});

test("data URLs classify non-text media vs disguised inline text like OpenCode", () => {
  expect(
    inspectDataAttachment(`data:image/png;base64,${PNG_1X1_BASE64}`, 64),
  ).toEqual({ kind: "media" });
  expect(
    inspectDataAttachment(
      `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n").toString("base64")}`,
      64,
    ),
  ).toEqual({ kind: "media" });
  expect(
    inspectDataAttachment("data:application/octet-stream;base64,/w==", 64),
  ).toEqual({ kind: "media" });
  // Valid UTF-8 text disguised as an image is still sniffed as text/plain by OpenCode.
  const disguised = inspectDataAttachment(
    `data:image/png;base64,${Buffer.from("token = secret").toString("base64")}`,
    64,
  );
  expect(disguised).toEqual({
    kind: "text",
    text: "token = secret",
    plain: "token = secret",
  });
  // Truncated multi-byte UTF-8 tails are accepted by OpenCode's streaming
  // TextDecoder, so GateGoblin must classify and screen them as text too.
  const truncated = Buffer.concat([
    Buffer.from("token = secret\n"),
    Buffer.from([0xe2, 0x82]),
  ]).toString("base64");
  for (const mime of ["text/plain", "application/octet-stream", "image/png"]) {
    expect(
      inspectDataAttachment(`data:${mime};base64,${truncated}`, 64),
    ).toEqual({
      kind: "text",
      text: "token = secret\n\ufffd",
      plain: "token = secret\n\ufffd",
    });
  }
  // Invalid mid-stream UTF-8 is not streaming UTF-8 (binary/media, rejected as text/plain).
  const invalidMid = Buffer.concat([
    Buffer.from("token = "),
    Buffer.from([0xe2, 0x82, 0x20]),
  ]).toString("base64");
  expect(
    inspectDataAttachment(
      `data:application/octet-stream;base64,${invalidMid}`,
      64,
    ),
  ).toEqual({ kind: "media" });
  expect(() =>
    inspectDataAttachment(`data:text/plain;base64,${invalidMid}`, 64),
  ).toThrow("UTF-8");
  // Non-canonical base64 is rejected regardless of declared type.
  for (const bad of ["YR==", "====", "YQ= ", "AA==AAAA", "Y-=="]) {
    expect(() =>
      inspectDataAttachment(`data:image/png;base64,${bad}`, 64),
    ).toThrow("canonical base64");
  }
  // Explicit text/plain still rejects media signatures and invalid UTF-8.
  expect(() =>
    inspectDataAttachment(`data:text/plain;base64,${PNG_1X1_BASE64}`, 256),
  ).toThrow();
  expect(() =>
    inspectDataAttachment("data:text/plain;base64,/w==", 64),
  ).toThrow();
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

  // Unsupported schemes and non-plain metadata are rejected before scanning.
  const before = seen.length;
  const invalidCases: [Pick<SessionPrompt, "prompt" | "metadata">, string][] = [
    [
      {
        prompt: {
          text: "ok",
          files: [{ uri: "https://example.com/file.txt" }],
        },
      },
      "Use a file:, data: or media:",
    ],
    [
      {
        prompt: { text: "ok" },
        metadata: {
          get sneaky() {
            return "SECRET_VALUE";
          },
        },
      },
      "plain JSON metadata",
    ],
  ];
  for (const [invalid, expected] of invalidCases) {
    const error = await screenPrompt(invalid, scanner).catch(
      (failure: unknown) => failure,
    );
    expect(
      error instanceof Error && error.message.includes(expected),
    ).toBeTrue();
  }
  expect(seen.length).toBe(before);
});
