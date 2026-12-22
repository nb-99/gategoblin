import { expect, test } from "bun:test";
import {
  budgetForPlatform,
  toolBaselines,
  type ToolCaseBaseline,
} from "./tool-baseline.ts";
import {
  formatToolReport,
  parseToolMeasurements,
  scoreToolReport,
  type ToolMeasurementRow,
  type ToolMeasurementSet,
} from "./tool-report.ts";
import { caseKey, measure, toolCases } from "./tools.ts";

function syntheticSet(
  overrides: Record<string, Partial<ToolMeasurementRow>> = {},
  {
    omit,
    platform = "linux",
    arch = "x64",
  }: { omit?: string; platform?: string; arch?: string } = {},
): ToolMeasurementSet {
  const cases = new Map<string, ToolMeasurementRow>();
  for (const spec of toolBaselines) {
    const key = caseKey(spec);
    if (key === omit) continue;
    const budget = budgetForPlatform(spec, platform);
    const mac = platform === "darwin" && arch === "arm64";
    const linux = platform === "linux" && arch === "x64";
    const recorded = mac ? spec.macOS : linux ? spec.linux : undefined;
    const base: ToolMeasurementRow = {
      hook: spec.hook,
      workload: spec.workload,
      outcome: spec.outcome,
      input_B: spec.inputBytes,
      scanned_B: spec.scannedBytesCeiling,
      attempts: 1,
      first_use_ms: budget * 2,
      median_ms: recorded
        ? recorded.medianMs
        : Number((budget * 0.4).toFixed(2)),
      p95_ms: recorded ? recorded.p95Ms : Number((budget * 0.5).toFixed(2)),
      queue_p95_ms: recorded ? recorded.queueP95Ms : 0,
      queue_max_ms: recorded ? recorded.queueP95Ms : 0,
      Bun_peak_MiB: recorded ? recorded.clientMiB : 40,
      helper_peak_MiB: recorded
        ? recorded.helperMiB
        : platform === "linux"
          ? 35
          : null,
    };
    cases.set(key, { ...base, ...overrides[key] });
  }
  return {
    revision: "a".repeat(40),
    platform,
    arch,
    environment: "synthetic host, Bun 1.4.5, Betterleaks 2.0.3",
    cases,
  };
}

test("tool baselines cover every defined tool benchmark case", () => {
  expect(toolBaselines.map(caseKey)).toEqual(toolCases.map(caseKey));
});

for (const spec of toolBaselines) {
  test(`${caseKey(spec)} verifies exact result, zero retries and byte ceiling`, async () => {
    const trial = await measure(spec, "verify");
    if (!trial) throw new Error("Missing verification trial");
    expect(trial.inputBytes).toBe(spec.inputBytes);
    expect(trial.scannedBytes).toBeLessThanOrEqual(spec.scannedBytesCeiling);
    expect(trial.attempts).toBe(1);
    expect(
      Number.isFinite(trial.firstUseMs) && trial.firstUseMs >= 0,
    ).toBeTrue();
    expect(Number.isFinite(trial.warmMs) && trial.warmMs >= 0).toBeTrue();
  }, 30_000);
}

test("samples within every warm p95 budget pass with zero misses even when first-use is slow", () => {
  const samples = syntheticSet();
  const report = scoreToolReport(samples);
  expect(report.passed).toBeTrue();
  expect(report.budgetMisses).toHaveLength(0);
  expect(report.flagged).toHaveLength(0);
  const summary = formatToolReport(report, samples);
  expect(summary).toContain("0 budget misses, 0 cases to investigate");
  expect(summary).toContain("recorded Linux baseline (e574ad0, AMD EPYC 9V45)");

  const unrecorded = syntheticSet({}, { platform: "linux", arch: "arm64" });
  const unrecordedReport = scoreToolReport(unrecorded);
  expect(unrecordedReport.passed).toBeTrue();
  expect(unrecordedReport.flagged).toHaveLength(0);
  expect(formatToolReport(unrecordedReport, unrecorded)).toContain(
    "explicit warm p95 budgets only",
  );
});

test("a latency regression in one workload trips only that workload's platform warm p95 budget", () => {
  const target: ToolCaseBaseline = toolBaselines.find(
    (entry) => caseKey(entry) === "execute.after yaml clean",
  )!;
  const targetKey = caseKey(target);
  const linuxBudget = budgetForPlatform(target, "linux");
  const macBudget = budgetForPlatform(target, "darwin");
  expect(linuxBudget).toBeGreaterThan(macBudget);

  // Between macOS and Linux budgets: passes on Linux, misses on macOS.
  const between = macBudget + 1;
  const linuxBetween = scoreToolReport(
    syntheticSet({ [targetKey]: { p95_ms: between } }),
  );
  expect(linuxBetween.passed).toBeTrue();
  expect(linuxBetween.budgetMisses).toHaveLength(0);

  const macBetween = scoreToolReport(
    syntheticSet(
      { [targetKey]: { p95_ms: between } },
      { platform: "darwin", arch: "arm64" },
    ),
  );
  expect(macBetween.passed).toBeFalse();
  expect(macBetween.budgetMisses.map((entry) => entry.key)).toEqual([
    targetKey,
  ]);
  expect(
    macBetween.cases.filter(
      (entry) => entry.key !== targetKey && !entry.passed,
    ),
  ).toHaveLength(0);
  const summary = formatToolReport(
    macBetween,
    syntheticSet(
      { [targetKey]: { p95_ms: between } },
      { platform: "darwin", arch: "arm64" },
    ),
  );
  expect(summary).toContain("1 budget misses");
  expect(summary).toContain(`BUDGET MISS (p95>${macBudget}ms`);
});

test("sub-millisecond jitter below 0.5 ms does not false-flag baseline comparisons", () => {
  const control = toolBaselines.find(
    (entry) => caseKey(entry) === "execute.after control clean",
  )!;
  const key = caseKey(control);

  const noisy = syntheticSet(
    {
      [key]: {
        median_ms: Number((control.macOS.medianMs + 0.05).toFixed(2)),
        p95_ms: Number((control.macOS.p95Ms + 0.05).toFixed(2)),
        queue_p95_ms: 0.2,
      },
    },
    { platform: "darwin", arch: "arm64" },
  );
  const noisyReport = scoreToolReport(noisy);
  expect(noisyReport.flagged).toHaveLength(0);

  const realRegression = syntheticSet(
    {
      [key]: {
        median_ms: Number((control.macOS.medianMs + 0.6).toFixed(2)),
        p95_ms: Number((control.macOS.p95Ms + 0.6).toFixed(2)),
      },
    },
    { platform: "darwin", arch: "arm64" },
  );
  const regressed = scoreToolReport(realRegression).cases.find(
    (entry) => entry.key === key,
  )!;
  expect(regressed.baselineFlags).toEqual(["median_ms", "p95_ms"]);
});

test("unexpected retries, missing workloads or changed reference inputs throw an error", () => {
  const withRetry = syntheticSet({
    "execute.before control clean": { attempts: 2 },
  });
  expect(() => scoreToolReport(withRetry)).toThrow("Unexpected attempts (2)");

  const withZeroAttempts = syntheticSet({
    "execute.after rows marked": { attempts: 0 },
  });
  expect(() => scoreToolReport(withZeroAttempts)).toThrow(
    "Unexpected attempts (0)",
  );

  const missingCase = syntheticSet(
    {},
    { omit: "execute.after multiblock split" },
  );
  expect(() => scoreToolReport(missingCase)).toThrow(
    "Missing workload: execute.after multiblock split",
  );

  const current = syntheticSet();
  const changedReference = syntheticSet({
    "execute.before control clean": { input_B: 999 },
  });
  expect(() =>
    scoreToolReport(current, toolBaselines, changedReference),
  ).toThrow("Reference workload changed for execute.before control clean");
});

test("JSONL parser rejects malformed metadata and parses valid rows", () => {
  const valid = syntheticSet({}, { platform: "darwin", arch: "arm64" });
  const header = JSON.stringify({
    revision: valid.revision,
    platform: valid.platform,
    arch: valid.arch,
    cpu: "Apple M4 Pro",
    bun: "1.4.5",
    betterleaks: "2.0.3",
    warmups: 3,
    repetitions: 50,
  });
  const jsonl = [
    header,
    ...[...valid.cases.values()].map((row) => JSON.stringify(row)),
  ].join("\n");
  const parsed = parseToolMeasurements(jsonl, "synthetic.jsonl");
  expect(parsed.cases.size).toBe(toolBaselines.length);
  expect(scoreToolReport(parsed).budgetMisses).toHaveLength(0);

  expect(() =>
    parseToolMeasurements(
      JSON.stringify({ warmups: 3, repetitions: 10 }),
      "bad.jsonl",
    ),
  ).toThrow("Unexpected sampling");
});
