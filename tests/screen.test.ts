import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { screen } from "../src/protection/screen.ts";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "./screening-corpus.ts";

function scan(input: string) {
  let text = input;
  for (const marker of syntheticMarkers)
    text = text.replaceAll(marker, "[REDACTED]");
  return Promise.resolve(text);
}

const outcomes = {
  preserve: "clean",
  redact: "redacted",
  withhold: "withheld",
} as const;

for (const sample of screeningCases) {
  test(`${sample.id}: ${outcomes[sample.expected]}`, async () => {
    const use = sample.surface === "tool-arguments" ? "action" : "content";
    const result = await screen(use, sample.chunks, scan);
    expect(result.kind).toBe(outcomes[sample.expected]);
    // Compare booleans so a regression cannot print the payload.
    if (result.kind === "withheld" || result.kind === "failed") {
      expect(Object.keys(result)).toEqual(["kind"]);
    } else {
      expect(
        matchesExpected(sample, { kind: "delivered", text: result.text }),
      ).toBe(true);
    }
  });
}

test("a changed target withholds the action even without a replacement marker", async () => {
  const result = await screen("action", ["write to café"], (text) =>
    Promise.resolve(text.normalize("NFD")),
  );
  expect(result.kind).toBe("withheld");
  expect(Object.keys(result)).toEqual(["kind"]);
});

test("a synchronous scanner error fails without exposing the input", async () => {
  const result = await screen("content", ["synthetic input"], (input) => {
    throw new Error(input);
  });
  expect(result.kind).toBe("failed");
  expect(Object.keys(result)).toEqual(["kind"]);
});

for (const use of ["content", "action"] as const) {
  test(`${use}: failed scan returns neither fragments nor error details`, async () => {
    const chunks = ["prefix", syntheticMarkers[0]];
    const result = await screen(use, chunks, (text) =>
      text === chunks.join("") ? Promise.reject(new Error(text)) : scan(text),
    ).catch(() => {
      throw new Error("Scanner error escaped screening");
    });
    expect(result.kind).toBe("failed");
    expect(Object.keys(result)).toEqual(["kind"]);
  });
}

function fragment(input: string, cuts: number[]) {
  const ends = cuts.map((cut) => cut % (input.length + 1));
  ends.sort((a, b) => a - b);
  ends.push(input.length);
  return ends.map((end, i) => input.slice(ends[i - 1] ?? 0, end));
}

test("chunk boundaries preserve benign text and never expose a split marker", async () => {
  const benign = fc.string({ unit: "binary", maxLength: 40 });
  await fc.assert(
    fc.asyncProperty(
      benign,
      benign,
      fc.integer({ min: 0, max: syntheticMarkers.length - 1 }),
      fc.nat(),
      fc.array(fc.nat(), { maxLength: 20 }),
      async (before, after, index, split, cuts) => {
        // Generate a marker index so fast-check never prints the marker.
        const marker = syntheticMarkers[index]!;
        const input = before + marker + after;
        const inside = before.length + 1 + (split % (marker.length - 1));
        const chunks = fragment(input, [inside, ...cuts]);
        const content = await screen("content", chunks, scan);
        const action = await screen("action", chunks, scan);
        const benignChunks = fragment(before + after, cuts);
        const clean = await screen("content", benignChunks, scan);
        const unchanged = await screen("action", benignChunks, scan);
        return (
          content.kind === "redacted" &&
          content.text === before + "[REDACTED]" + after &&
          action.kind === "withheld" &&
          !("text" in action) &&
          clean.kind === "clean" &&
          clean.text === before + after &&
          unchanged.kind === "clean" &&
          unchanged.text === before + after
        );
      },
    ),
    { numRuns: 500 },
  );
});
