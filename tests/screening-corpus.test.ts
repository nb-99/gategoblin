import { expect, test } from "bun:test";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "./screening-corpus.ts";

test("screening cases have unique IDs and cover all three outcomes", () => {
  const ids = new Set(screeningCases.map(({ id }) => id));
  expect(ids.size).toBe(screeningCases.length);
  expect(new Set(screeningCases.map(({ expected }) => expected))).toEqual(
    new Set(["preserve", "redact", "withhold"]),
  );
});

for (const sample of screeningCases) {
  test(`${sample.id}: ${sample.expected}`, () => {
    const input = sample.chunks.join("");
    const delivered = (text: string) =>
      matchesExpected(sample, { kind: "delivered", text });
    // Compare booleans so a failing assertion cannot print the payload.
    let cleaned = input;
    for (const marker of syntheticMarkers)
      cleaned = cleaned.replaceAll(marker, "[REDACTED]");
    const changed = cleaned !== input;
    expect(changed).toBe(sample.expected !== "preserve");
    expect(sample.expected === "withhold").toBe(
      sample.surface === "tool-arguments" && changed,
    );
    expect(matchesExpected(sample, { kind: "withheld" })).toBe(
      sample.expected === "withhold",
    );
    expect(delivered(cleaned)).toBe(sample.expected !== "withhold");
    expect(delivered(input)).toBe(sample.expected === "preserve");
    expect(delivered(cleaned + "!")).toBe(false);
    expect(matchesExpected(sample, { kind: "error" })).toBe(false);
  });
}
