import { helperP95Ms } from "./benchmark.ts";
import type { ToolHook, ToolOutcome, ToolWorkload } from "./tools.ts";

// Measured on e783fab, Apple M4 Pro (darwin/arm64), Bun 1.4.5, Betterleaks 2.0.3.
// Linux x86-64 timings remain unset until collected from the manual `tools`
// workflow on ubuntu-latest. Linux warm p95 budgets are provisional (~2.7x the
// macOS budget for dense YAML/JSON workloads, matching the measured Linux/M4-Pro
// dense-config ratio) and will be confirmed or tightened after that first run.
// Only inputBytes and scannedBytesCeiling are independent of host speed.
export const baselineRevision = "e783fab";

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
  linux?: PlatformTiming;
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
    macOS: {
      medianMs: 0.09,
      p95Ms: 0.15,
      queueP95Ms: 0,
      clientMiB: 15.3,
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
    macOS: {
      medianMs: 0.18,
      p95Ms: 0.26,
      queueP95Ms: 0,
      clientMiB: 16.7,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "yaml",
    outcome: "clean",
    inputBytes: 2164830,
    scannedBytesCeiling: 8388723,
    budgetMs: { macOS: 700, linux: 1900 },
    macOS: {
      medianMs: 316.02,
      p95Ms: 320.6,
      queueP95Ms: 317.13,
      clientMiB: 58.3,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "yaml",
    outcome: "marked",
    inputBytes: 2164880,
    scannedBytesCeiling: 8388919,
    budgetMs: { macOS: 700, linux: 1900 },
    macOS: {
      medianMs: 321.39,
      p95Ms: 326.82,
      queueP95Ms: 322.82,
      clientMiB: 50.8,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "rows",
    outcome: "clean",
    inputBytes: 810010,
    scannedBytesCeiling: 1940202,
    budgetMs: { macOS: 800, linux: 2200 },
    macOS: {
      medianMs: 363.48,
      p95Ms: 385,
      queueP95Ms: 381.8,
      clientMiB: 32.1,
      helperMiB: null,
    },
  },
  {
    hook: "execute.before",
    workload: "rows",
    outcome: "marked",
    inputBytes: 810027,
    scannedBytesCeiling: 1940317,
    budgetMs: { macOS: 800, linux: 2200 },
    macOS: {
      medianMs: 356.04,
      p95Ms: 367.79,
      queueP95Ms: 364.53,
      clientMiB: 31.8,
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
    macOS: {
      medianMs: 0.03,
      p95Ms: 0.05,
      queueP95Ms: 0,
      clientMiB: 15.3,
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
    macOS: {
      medianMs: 0.05,
      p95Ms: 0.09,
      queueP95Ms: 0,
      clientMiB: 15.2,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "yaml",
    outcome: "clean",
    inputBytes: 2164843,
    scannedBytesCeiling: 4194420,
    budgetMs: { macOS: 350, linux: 950 },
    macOS: {
      medianMs: 167.81,
      p95Ms: 170.45,
      queueP95Ms: 169.33,
      clientMiB: 28.8,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "yaml",
    outcome: "marked",
    inputBytes: 2164893,
    scannedBytesCeiling: 4194518,
    budgetMs: { macOS: 350, linux: 950 },
    macOS: {
      medianMs: 167.66,
      p95Ms: 171.11,
      queueP95Ms: 170.01,
      clientMiB: 33.6,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "rows",
    outcome: "clean",
    inputBytes: 810066,
    scannedBytesCeiling: 2020293,
    budgetMs: { macOS: 800, linux: 2200 },
    macOS: {
      medianMs: 369.23,
      p95Ms: 374.71,
      queueP95Ms: 371.15,
      clientMiB: 31.5,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "rows",
    outcome: "marked",
    inputBytes: 810083,
    scannedBytesCeiling: 2020408,
    budgetMs: { macOS: 800, linux: 2200 },
    macOS: {
      medianMs: 367.45,
      p95Ms: 371.68,
      queueP95Ms: 368.27,
      clientMiB: 33.1,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "clean",
    inputBytes: 33710,
    scannedBytesCeiling: 132263,
    budgetMs: { macOS: 10, linux: helperP95Ms.long },
    macOS: {
      medianMs: 0.47,
      p95Ms: 0.88,
      queueP95Ms: 0,
      clientMiB: 29.5,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "marked",
    inputBytes: 33760,
    scannedBytesCeiling: 132459,
    budgetMs: { macOS: 10, linux: helperP95Ms.long },
    macOS: {
      medianMs: 0.6,
      p95Ms: 1.1,
      queueP95Ms: 0.05,
      clientMiB: 28.9,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "split",
    inputBytes: 33760,
    scannedBytesCeiling: 132459,
    budgetMs: { macOS: 10, linux: helperP95Ms.long },
    macOS: {
      medianMs: 0.59,
      p95Ms: 1.12,
      queueP95Ms: 0.06,
      clientMiB: 31,
      helperMiB: null,
    },
  },
  {
    hook: "execute.after",
    workload: "multiblock",
    outcome: "repeat",
    inputBytes: 33785,
    scannedBytesCeiling: 132555,
    budgetMs: { macOS: 10, linux: helperP95Ms.long },
    macOS: {
      medianMs: 0.67,
      p95Ms: 1.46,
      queueP95Ms: 0.41,
      clientMiB: 30.3,
      helperMiB: null,
    },
  },
];
