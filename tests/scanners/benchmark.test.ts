import { expect, test } from "bun:test";
import { summarize, verify } from "./benchmark.ts";
import { syntheticMarkers } from "../screening-corpus.ts";

const MiB = 1024 ** 2;
const sample = (ms: number, peakBytes = 128 * MiB) => ({ ms, peakBytes });

test("one slow scan can miss throughput without moving nearest-rank p95", () => {
  const samples = Array.from({ length: 20 }, () => sample(50));
  const tiny = Array.from({ length: 20 }, () => sample(40));
  expect(summarize(samples, 1024, { baseline: tiny }).budget).toBe("pass");
  samples[0] = sample(1050);
  expect(summarize(samples, 65536, { baseline: tiny })).toMatchObject({
    median: 50,
    p95: 50,
    extra: 10,
    rate: 10,
    budget: "throughput",
  });
  samples[1] = sample(51, 128 * MiB + 1);
  expect(summarize(samples, 65536).budget).toBe("p95+throughput+memory");
});

test("a full MiB at the long-context limit meets both targets", () => {
  expect(summarize([sample(250)], MiB)).toMatchObject({
    mibPerSecond: 4,
    budget: "pass",
  });
  expect(summarize([sample(250.001)], MiB).budget).toBe("p95+throughput");
});

test("score helper startup separately from warm scans and CLI baselines", () => {
  const first = { phase: "first" } as const;
  const warm = { phase: "warm" } as const;
  expect(summarize([sample(500)], 1024, first).budget).toBe("pass");
  expect(summarize([sample(501)], 1024, first).budget).toBe("p95");
  expect(summarize([sample(80, 129 * MiB)], 1024, first).budget).toBe("memory");
  expect(summarize([sample(80)], 1024, { phase: "first-use" }).budget).toBe(
    "p95",
  );
  for (const bytes of [1024, 65536, MiB]) {
    const target = bytes === MiB ? 25 : 5;
    expect(summarize([sample(target)], bytes, warm).budget).toBe("pass");
    expect(summarize([sample(target + 1)], bytes, warm).budget).toBe("p95");
    expect(summarize([sample(target + 1)], bytes).budget).toBe("pass");
  }
});

test("reject scans that skip the final marker or truncate the benign prefix", () => {
  const input = `context\n${syntheticMarkers[0]}\n`;
  const request = { input, expected: "context\n[REDACTED]\n", markerLine: 2 };
  expect(() =>
    verify("gitleaks", "detect", request, { code: 0, output: "[]" }),
  ).toThrow("Incorrect benchmark detection");
  expect(() =>
    verify("betterleaks", "redact", request, {
      code: 0,
      output: "[REDACTED]\n",
    }),
  ).toThrow("Incorrect benchmark redaction");
});
