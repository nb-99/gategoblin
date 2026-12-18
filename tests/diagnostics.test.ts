import { expect, test } from "bun:test";
import {
  createDebugSession,
  createDiagnostics,
  FAILURE_NOTICES,
  summarizeScanTimings,
  validateScanTiming,
  type ScanTiming,
} from "../src/diagnostics.ts";
import { screen, type ScreeningDecision } from "../src/protection/screen.ts";
import { syntheticMarkers } from "./screening-corpus.ts";

const makeTiming = (overrides?: Partial<ScanTiming>): ScanTiming => ({
  queueMs: 1,
  scanMs: 2,
  recoveryMs: 0,
  largestBlockerMs: 1,
  attempts: 1,
  fieldsScanned: overrides?.attempts === 0 ? 0 : 1,
  outcome: "clean",
  ...overrides,
});

function assertNoMarkers(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const marker of syntheticMarkers) {
    expect(serialized.includes(marker)).toBe(false);
  }
}

test("validates allowlisted fields and rejects unapproved fields and synthetic markers", () => {
  const outcomes: readonly ScanTiming["outcome"][] = [
    "clean",
    "redacted",
    "withheld",
    "failed",
    "cancelled",
    "expired",
    "overloaded",
    "unavailable",
    "closed",
  ];
  for (const outcome of outcomes) {
    for (const attempts of [0, 1, 2] as const) {
      const valid = validateScanTiming(makeTiming({ outcome, attempts }));
      expect(valid).not.toBeNull();
      expect(Object.keys(valid!).sort()).toEqual([
        "attempts",
        "fieldsScanned",
        "largestBlockerMs",
        "outcome",
        "queueMs",
        "recoveryMs",
        "scanMs",
      ]);
    }
  }

  const sink = createDiagnostics({ now: () => 10_000 });
  const sym = Symbol(syntheticMarkers[0]);
  const invalid: unknown[] = [
    null,
    [],
    { ...makeTiming(), payload: syntheticMarkers[0] },
    { ...makeTiming(), recordedAtMs: 999 },
    { ...makeTiming(), [sym]: syntheticMarkers[1] },
    { ...makeTiming(), outcome: syntheticMarkers[2] },
    { ...makeTiming(), attempts: 3 },
    { ...makeTiming(), attempts: 0, fieldsScanned: 1 },
    makeTiming({ outcome: "field-limit" }),
    ...[-1, 1.5, 4097, syntheticMarkers[0]].map((fieldsScanned) => ({
      ...makeTiming(),
      fieldsScanned,
    })),
    { ...makeTiming(), queueMs: -1 },
    { ...makeTiming(), scanMs: Number.NaN },
    { ...makeTiming(), recoveryMs: Number.POSITIVE_INFINITY },
  ];
  for (const item of invalid) {
    sink.record(item as ScanTiming);
  }

  expect(sink.snapshot()).toEqual([]);
  expect(sink.lastNotice()).toBe(FAILURE_NOTICES.invalidEvent);
  assertNoMarkers({
    snapshot: sink.snapshot(),
    summary: sink.summary(),
    notice: sink.lastNotice(),
  });
});

test("stamps timestamps independently and enforces memory ring capacity and expiry", () => {
  let clock = 1_000;
  const sink = createDiagnostics({
    now: () => clock,
    maxMemoryRecords: 3,
    maxAgeMs: 500,
  });

  sink.record(makeTiming({ scanMs: 1 }));
  clock = 1_100;
  sink.record(makeTiming({ scanMs: 2 }));
  clock = 1_200;
  sink.record(makeTiming({ scanMs: 3 }));
  clock = 1_300;
  sink.record(makeTiming({ scanMs: 4 }));

  expect(sink.snapshot().map((r) => r.scanMs)).toEqual([2, 3, 4]);
  expect(sink.snapshot().map((r) => r.recordedAtMs)).toEqual([
    1_100, 1_200, 1_300,
  ]);

  clock = 1_750;
  const afterExpiry = sink.snapshot();
  expect(afterExpiry.map((r) => r.scanMs)).toEqual([4]);
  (afterExpiry[0] as { scanMs: number }).scanMs = 999;
  expect(sink.snapshot()[0]?.scanMs).toBe(4);
});

test("summarizes fast completed scans blocked by one request separately from multiple blockers, recovery and incomplete scans", () => {
  const summary = summarizeScanTimings([
    makeTiming({
      scanMs: 2,
      queueMs: 1,
      largestBlockerMs: 1,
      outcome: "clean",
    }),
    makeTiming({
      scanMs: 2,
      queueMs: 100,
      largestBlockerMs: 100,
      fieldsScanned: 512,
      outcome: "redacted",
    }),
    makeTiming({
      scanMs: 3,
      queueMs: 100,
      largestBlockerMs: 10,
      outcome: "withheld",
    }),
    makeTiming({
      scanMs: 5,
      queueMs: 0,
      largestBlockerMs: 0,
      recoveryMs: 100,
      outcome: "clean",
    }),
    makeTiming({
      scanMs: 12,
      queueMs: 50,
      largestBlockerMs: 50,
      outcome: "clean",
    }),
    makeTiming({
      scanMs: 0,
      queueMs: 40,
      largestBlockerMs: 40,
      attempts: 0,
      outcome: "cancelled",
    }),
    makeTiming({
      scanMs: 2,
      queueMs: 30,
      largestBlockerMs: 30,
      attempts: 2,
      outcome: "failed",
    }),
  ]);

  expect(summary).toEqual({
    total: 7,
    completed: 5,
    incomplete: 2,
    neverRan: 1,
    fieldCountSamples: 7,
    fieldLimitRejections: 0,
    totalFieldsScanned: 517,
    maxFieldsScanned: 512,
    fastCompleted: 4,
    fastBlockedBySingle: 1,
    fastBlockedBySingleRatio: 0.25,
    fastDelayedByMultiple: 1,
    fastDelayedByRecovery: 1,
  });
  expect(summarizeScanTimings([]).fastBlockedBySingleRatio).toBeNull();
});

test("temporary debugging requires explicit opt-in and expiry, screens content, withholds on failure or expiry and stops on stop()", async () => {
  let calls = 0;
  const disabled = createDebugSession({
    screen: () => {
      calls += 1;
      return Promise.resolve({ kind: "clean", text: "ok" });
    },
  });
  expect(disabled.isActive()).toBe(false);
  expect(await disabled.screen(["benign", syntheticMarkers[0]])).toEqual({
    kind: "inactive",
  });
  expect(calls).toBe(0);

  let clock = 5_000;
  const redactScan = (input: string) => {
    let text = input;
    for (const m of syntheticMarkers) text = text.replaceAll(m, "[REDACTED]");
    return Promise.resolve(text);
  };
  const active = createDebugSession({
    enabled: true,
    expiresAtMs: 6_000,
    now: () => clock,
    screen: (chunks) => screen("content", chunks, redactScan),
  });

  const redacted = await active.screen([
    "before ",
    syntheticMarkers[0],
    " after",
  ]);
  expect(redacted).toEqual({
    kind: "screened",
    text: "before [REDACTED] after",
    redacted: true,
  });
  assertNoMarkers(redacted);

  active.stop();
  expect(active.isActive()).toBe(false);
  expect(await active.screen(["after stop"])).toEqual({ kind: "inactive" });

  const failingScreens: Array<
    (chunks: readonly string[]) => Promise<ScreeningDecision>
  > = [
    () => Promise.resolve({ kind: "withheld" }),
    () => Promise.resolve({ kind: "failed" }),
    () => Promise.reject(new Error(syntheticMarkers[1])),
    () => {
      throw new Error(syntheticMarkers[2]);
    },
    (chunks) => {
      clock = 7_000;
      return Promise.resolve({ kind: "clean", text: chunks.join("") });
    },
  ];
  for (const fn of failingScreens) {
    clock = 5_500;
    const session = createDebugSession({
      enabled: true,
      expiresAtMs: 6_000,
      now: () => clock,
      screen: fn,
    });
    const result = await session.screen(["ctx ", syntheticMarkers[0]]);
    expect(result).toEqual({
      kind: "withheld",
      notice: FAILURE_NOTICES.debugWithheld,
    });
    assertNoMarkers(result);
  }
});
