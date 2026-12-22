import { helperP95Ms } from "./benchmark.ts";
import type { ToolHook, ToolOutcome, ToolWorkload } from "./tools.ts";

// Measured on e574ad0 on Linux x86-64 (AMD EPYC 9V45, GitHub Actions run
// 51137055175) and macOS ARM64 (Apple M4 Pro), both with Bun 1.4.5 and
// Betterleaks 2.0.3. See CONTRIBUTING.md.
// Only inputBytes and scannedBytesCeiling are independent of host speed.
export const baselineRevision = "e574ad0";

export type PlatformTiming = {
  medianMs: number;
  p95Ms: number;
  queueP95Ms: number;
  clientMiB: number;
  helperMiB: number | null;
};

export type ToolCaseBaseline = {
  hook: ToolHook;
  workload: ToolWorkload;
  outcome: ToolOutcome;
  inputBytes: number;
  scannedBytesCeiling: number;
  // Explicit warm p95 latency budgets in milliseconds, scored independently per case.
  budgetMs: {
    macOS: number;
    linux: number;
  };
  linux: PlatformTiming;
  macOS: PlatformTiming;
};

export function budgetForPlatform(
  spec: ToolCaseBaseline,
  platform: string = process.platform,
) {
  return platform === "linux" ? spec.budgetMs.linux : spec.budgetMs.macOS;
}

export const toolBaselines: readonly ToolCaseBaseline[] = [
  {
    hook: "execute.before",
    workload: "control",
    outcome: "clean",
    inputBytes: 34,
    scannedBytesCeiling: 136,
    budgetMs: { macOS: helperP95Ms.routine, linux: helperP95Ms.routine },
    linux: {
      medianMs: 0.26,
      p95Ms: 1.66,
      queueP95Ms: 0.13,
      clientMiB: 49.4,
      helperMiB: 28.7,
    },
    macOS: {
      medianMs: 0.11,
      p95Ms: 0.17,
      queueP95Ms: 0,
      clientMiB: 15.4,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "control",
    outcome: "marked",
    inputBytes: 75,
    scannedBytesCeiling: 301,
    budgetMs: { macOS: helperP95Ms.routine, linux: helperP95Ms.routine },
    linux: {
      medianMs: 0.43,
      p95Ms: 1.71,
      queueP95Ms: 0.23,
      clientMiB: 50.5,
      helperMiB: 29.8,
    },
    macOS: {
      medianMs: 0.19,
      p95Ms: 0.32,
      queueP95Ms: 0,
      clientMiB: 16.8,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "yaml",
    outcome: "clean",
    inputBytes: 2164830,
    scannedBytesCeiling: 8388723,
    budgetMs: { macOS: 700, linux: 1100 },
    linux: {
      medianMs: 519.26,
      p95Ms: 548.61,
      queueP95Ms: 542.04,
      clientMiB: 101.6,
      helperMiB: 56,
    },
    macOS: {
      medianMs: 327.3,
      p95Ms: 331.37,
      queueP95Ms: 327.45,
      clientMiB: 40.7,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "yaml",
    outcome: "marked",
    inputBytes: 2164880,
    scannedBytesCeiling: 8388919,
    budgetMs: { macOS: 700, linux: 1100 },
    linux: {
      medianMs: 511.12,
      p95Ms: 546.47,
      queueP95Ms: 539.05,
      clientMiB: 119.7,
      helperMiB: 52.6,
    },
    macOS: {
      medianMs: 327.89,
      p95Ms: 333.49,
      queueP95Ms: 329.74,
      clientMiB: 66.2,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "rows",
    outcome: "clean",
    inputBytes: 810010,
    scannedBytesCeiling: 1940202,
    budgetMs: { macOS: 800, linux: 1300 },
    linux: {
      medianMs: 557.33,
      p95Ms: 589.81,
      queueP95Ms: 581.19,
      clientMiB: 72.7,
      helperMiB: 47.7,
    },
    macOS: {
      medianMs: 356.62,
      p95Ms: 369.49,
      queueP95Ms: 366.3,
      clientMiB: 33.7,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "rows",
    outcome: "marked",
    inputBytes: 810027,
    scannedBytesCeiling: 1940317,
    budgetMs: { macOS: 800, linux: 1300 },
    linux: {
      medianMs: 549.16,
      p95Ms: 624.31,
      queueP95Ms: 615.81,
      clientMiB: 71.9,
      helperMiB: 47.8,
    },
    macOS: {
      medianMs: 362.55,
      p95Ms: 370.88,
      queueP95Ms: 367.2,
      clientMiB: 43.5,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "control",
    outcome: "clean",
    inputBytes: 46,
    scannedBytesCeiling: 31,
    budgetMs: { macOS: helperP95Ms.routine, linux: helperP95Ms.routine },
    linux: {
      medianMs: 0.06,
      p95Ms: 0.16,
      queueP95Ms: 0,
      clientMiB: 49.7,
      helperMiB: 29.4,
    },
    macOS: {
      medianMs: 0.03,
      p95Ms: 0.07,
      queueP95Ms: 0,
      clientMiB: 15.9,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "control",
    outcome: "marked",
    inputBytes: 84,
    scannedBytesCeiling: 69,
    budgetMs: { macOS: helperP95Ms.routine, linux: helperP95Ms.routine },
    linux: {
      medianMs: 0.1,
      p95Ms: 0.19,
      queueP95Ms: 0,
      clientMiB: 49.7,
      helperMiB: 28,
    },
    macOS: {
      medianMs: 0.05,
      p95Ms: 0.08,
      queueP95Ms: 0,
      clientMiB: 15.6,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "yaml",
    outcome: "clean",
    inputBytes: 2164843,
    scannedBytesCeiling: 4194420,
    budgetMs: { macOS: 350, linux: 550 },
    linux: {
      medianMs: 256.97,
      p95Ms: 270.19,
      queueP95Ms: 267.09,
      clientMiB: 73.8,
      helperMiB: 43.5,
    },
    macOS: {
      medianMs: 164.79,
      p95Ms: 176.93,
      queueP95Ms: 175.86,
      clientMiB: 36.2,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "yaml",
    outcome: "marked",
    inputBytes: 2164893,
    scannedBytesCeiling: 4194518,
    budgetMs: { macOS: 350, linux: 550 },
    linux: {
      medianMs: 254.94,
      p95Ms: 263.19,
      queueP95Ms: 261.33,
      clientMiB: 82.8,
      helperMiB: 43.5,
    },
    macOS: {
      medianMs: 164.37,
      p95Ms: 169.84,
      queueP95Ms: 168.7,
      clientMiB: 38.8,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "rows",
    outcome: "clean",
    inputBytes: 810066,
    scannedBytesCeiling: 2020293,
    budgetMs: { macOS: 800, linux: 1300 },
    linux: {
      medianMs: 556.79,
      p95Ms: 589.85,
      queueP95Ms: 578.05,
      clientMiB: 72.8,
      helperMiB: 48,
    },
    macOS: {
      medianMs: 360.71,
      p95Ms: 377.66,
      queueP95Ms: 374.37,
      clientMiB: 36.1,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "rows",
    outcome: "marked",
    inputBytes: 810083,
    scannedBytesCeiling: 2020408,
    budgetMs: { macOS: 800, linux: 1300 },
    linux: {
      medianMs: 565.36,
      p95Ms: 579.36,
      queueP95Ms: 568.9,
      clientMiB: 74.2,
      helperMiB: 48.1,
    },
    macOS: {
      medianMs: 358.39,
      p95Ms: 370.94,
      queueP95Ms: 367.63,
      clientMiB: 35.3,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "clean",
    inputBytes: 33710,
    scannedBytesCeiling: 132263,
    budgetMs: { macOS: 10, linux: 15 },
    linux: {
      medianMs: 0.96,
      p95Ms: 2.52,
      queueP95Ms: 0.81,
      clientMiB: 62.2,
      helperMiB: 31.3,
    },
    macOS: {
      medianMs: 0.53,
      p95Ms: 0.99,
      queueP95Ms: 0,
      clientMiB: 31.1,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "marked",
    inputBytes: 33760,
    scannedBytesCeiling: 132459,
    budgetMs: { macOS: 10, linux: 15 },
    linux: {
      medianMs: 1.22,
      p95Ms: 2.23,
      queueP95Ms: 0.76,
      clientMiB: 61.9,
      helperMiB: 30.8,
    },
    macOS: {
      medianMs: 0.62,
      p95Ms: 1.06,
      queueP95Ms: 0,
      clientMiB: 30.5,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "split",
    inputBytes: 33760,
    scannedBytesCeiling: 132459,
    budgetMs: { macOS: 10, linux: 15 },
    linux: {
      medianMs: 1.17,
      p95Ms: 1.95,
      queueP95Ms: 0.86,
      clientMiB: 63.7,
      helperMiB: 30.7,
    },
    macOS: {
      medianMs: 0.64,
      p95Ms: 1.07,
      queueP95Ms: 0.02,
      clientMiB: 31.6,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "repeat",
    inputBytes: 33785,
    scannedBytesCeiling: 132555,
    budgetMs: { macOS: 10, linux: 15 },
    linux: {
      medianMs: 1.41,
      p95Ms: 3.82,
      queueP95Ms: 1.99,
      clientMiB: 62.4,
      helperMiB: 38.1,
    },
    macOS: {
      medianMs: 0.64,
      p95Ms: 1.02,
      queueP95Ms: 0,
      clientMiB: 31.3,
      helperMiB: null,
    },
  },
];
