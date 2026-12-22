import { readFileSync } from "node:fs";
import {
  baselineRevision,
  budgetForPlatform,
  toolBaselines,
  type ToolCaseBaseline,
} from "./tool-baseline.ts";
import {
  caseKey,
  type ToolHook,
  type ToolOutcome,
  type ToolWorkload,
} from "./tools.ts";

export type ToolMeasurementRow = {
  hook: ToolHook;
  workload: ToolWorkload;
  outcome: ToolOutcome;
  input_B: number;
  scanned_B: number;
  attempts: number;
  first_use_ms: number;
  median_ms: number;
  p95_ms: number;
  queue_p95_ms: number;
  queue_max_ms: number;
  Bun_peak_MiB: number;
  helper_peak_MiB: number | null;
};

export type ToolMeasurementSet = {
  revision: string;
  platform: string;
  arch: string;
  environment: string;
  cases: Map<string, ToolMeasurementRow>;
};

export type ToolCaseScore = {
  key: string;
  spec: ToolCaseBaseline;
  row: ToolMeasurementRow;
  budgetMs: number;
  budgetMiss: boolean;
  bytesExceeded: boolean;
  baselineFlags: string[];
  notes: string[];
  passed: boolean;
};

export type ToolReport = {
  cases: ToolCaseScore[];
  budgetMisses: ToolCaseScore[];
  flagged: ToolCaseScore[];
  passed: boolean;
};

function requireNumber(
  row: Record<string, unknown>,
  metric: string,
  key: string,
  source: string,
) {
  const value = row[metric];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`Invalid ${key} ${metric} in ${source}`);
  return value;
}

function optionalNumber(
  row: Record<string, unknown>,
  metric: string,
  key: string,
  source: string,
) {
  const value = row[metric];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`Invalid ${key} ${metric} in ${source}`);
  return value;
}

export function parseToolMeasurements(
  content: string,
  source = "input",
): ToolMeasurementSet {
  const lines = content.trim().split("\n").filter(Boolean);
  if (!lines.length) throw new Error(`Empty measurements in ${source}`);
  const [host, ...rawRows] = lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  if (!host || host.repetitions !== 50 || host.warmups !== 3)
    throw new Error(`Unexpected sampling in ${source}`);
  const revision = host.revision;
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision))
    throw new Error(`Missing revision in ${source}`);
  if (typeof host.platform !== "string" || typeof host.arch !== "string")
    throw new Error(`Missing platform metadata in ${source}`);

  const cases = new Map<string, ToolMeasurementRow>();
  for (const raw of rawRows) {
    const hook = raw.hook;
    const workload = raw.workload;
    const outcome = raw.outcome;
    if (
      typeof hook !== "string" ||
      typeof workload !== "string" ||
      typeof outcome !== "string"
    )
      throw new Error(`Malformed case identifier in ${source}`);
    const key = caseKey({
      hook: hook as ToolHook,
      workload: workload as ToolWorkload,
      outcome: outcome as ToolOutcome,
    });
    if (cases.has(key)) throw new Error(`Duplicate case ${key} in ${source}`);
    cases.set(key, {
      hook: hook as ToolHook,
      workload: workload as ToolWorkload,
      outcome: outcome as ToolOutcome,
      input_B: requireNumber(raw, "input_B", key, source),
      scanned_B: requireNumber(raw, "scanned_B", key, source),
      attempts: requireNumber(raw, "attempts", key, source),
      first_use_ms: requireNumber(raw, "first_use_ms", key, source),
      median_ms: requireNumber(raw, "median_ms", key, source),
      p95_ms: requireNumber(raw, "p95_ms", key, source),
      queue_p95_ms: requireNumber(raw, "queue_p95_ms", key, source),
      queue_max_ms: requireNumber(raw, "queue_max_ms", key, source),
      Bun_peak_MiB: requireNumber(raw, "Bun_peak_MiB", key, source),
      helper_peak_MiB: optionalNumber(raw, "helper_peak_MiB", key, source),
    });
  }

  return {
    revision,
    platform: host.platform,
    arch: host.arch,
    environment: `${String(host.cpu)}, Bun ${String(host.bun)}, Betterleaks ${String(host.betterleaks)}`,
    cases,
  };
}

const LATENCY_MIN_DELTA_MS = 0.5;

function exceededBaseline(
  now: number,
  before: number,
  percentLimit: number,
  minDelta = 0,
) {
  const nowScaled = Math.round(now * 100);
  const beforeScaled = Math.round(before * 100);
  return (
    nowScaled - beforeScaled >= Math.round(minDelta * 100) &&
    nowScaled * 100 > beforeScaled * (100 + percentLimit)
  );
}

export function scoreToolCase(
  row: ToolMeasurementRow,
  spec: ToolCaseBaseline,
  options: {
    platform?: string;
    arch?: string;
    reference?: ToolMeasurementRow;
  } = {},
): ToolCaseScore {
  const key = caseKey(spec);
  if (row.attempts !== 1)
    throw new Error(`Unexpected attempts (${row.attempts}) for ${key}`);
  if (row.input_B !== spec.inputBytes)
    throw new Error(
      `Workload changed for ${key}: expected ${spec.inputBytes} B, got ${row.input_B} B`,
    );
  if (options.reference && options.reference.input_B !== spec.inputBytes)
    throw new Error(
      `Reference workload changed for ${key}: expected ${spec.inputBytes} B, got ${options.reference.input_B} B`,
    );

  const budgetMs = budgetForPlatform(spec, options.platform);
  const budgetMiss = row.p95_ms > budgetMs;
  const bytesExceeded = row.scanned_B > spec.scannedBytesCeiling;
  const baselineFlags: string[] = [];
  const notes: string[] = [];

  if (budgetMiss) notes.push(`p95>${budgetMs}ms`);
  if (bytesExceeded) notes.push("scanned_B");

  const mac = options.platform === "darwin" && options.arch === "arm64";
  const linux = options.platform === "linux" && options.arch === "x64";
  if (linux && row.helper_peak_MiB === null) notes.push("missing RSS");

  const recorded = mac ? spec.macOS : linux ? spec.linux : undefined;
  const refMedian = options.reference?.median_ms ?? recorded?.medianMs;
  const refP95 = options.reference?.p95_ms ?? recorded?.p95Ms;
  const refQueueP95 = options.reference?.queue_p95_ms ?? recorded?.queueP95Ms;
  const refBun = options.reference?.Bun_peak_MiB ?? recorded?.clientMiB;
  const refHelper = options.reference?.helper_peak_MiB ?? recorded?.helperMiB;

  if (
    refMedian !== undefined &&
    exceededBaseline(row.median_ms, refMedian, 15, LATENCY_MIN_DELTA_MS)
  )
    baselineFlags.push("median_ms");
  if (
    refP95 !== undefined &&
    exceededBaseline(row.p95_ms, refP95, 20, LATENCY_MIN_DELTA_MS)
  )
    baselineFlags.push("p95_ms");
  if (
    refQueueP95 !== undefined &&
    exceededBaseline(row.queue_p95_ms, refQueueP95, 20, LATENCY_MIN_DELTA_MS)
  )
    baselineFlags.push("queue_p95_ms");
  if (refBun !== undefined && exceededBaseline(row.Bun_peak_MiB, refBun, 20))
    baselineFlags.push("Bun_peak_MiB");
  if (
    refHelper !== undefined &&
    refHelper !== null &&
    row.helper_peak_MiB !== null &&
    exceededBaseline(row.helper_peak_MiB, refHelper, 20)
  )
    baselineFlags.push("helper_peak_MiB");

  for (const flag of baselineFlags) notes.push(`baseline:${flag}`);

  return {
    key,
    spec,
    row,
    budgetMs,
    budgetMiss,
    bytesExceeded,
    baselineFlags,
    notes,
    passed: !budgetMiss && !bytesExceeded,
  };
}

export function scoreToolReport(
  current: ToolMeasurementSet,
  baselines: readonly ToolCaseBaseline[] = toolBaselines,
  reference?: ToolMeasurementSet,
): ToolReport {
  if (
    reference &&
    (reference.platform !== current.platform || reference.arch !== current.arch)
  )
    throw new Error("Mismatched benchmark platforms");

  const cases: ToolCaseScore[] = [];
  for (const spec of baselines) {
    const key = caseKey(spec);
    const row = current.cases.get(key);
    if (!row) throw new Error(`Missing workload: ${key}`);
    const refRow = reference?.cases.get(key);
    if (reference && !refRow)
      throw new Error(`Missing reference workload: ${key}`);
    cases.push(
      scoreToolCase(row, spec, {
        platform: current.platform,
        arch: current.arch,
        ...(refRow && { reference: refRow }),
      }),
    );
  }

  const budgetMisses = cases.filter((entry) => entry.budgetMiss);
  const flagged = cases.filter((entry) => entry.notes.length > 0);
  return {
    cases,
    budgetMisses,
    flagged,
    passed: cases.every((entry) => entry.passed),
  };
}

function formatChange(now: number, before: number | undefined | null) {
  if (before === undefined || before === null || before === 0) return `${now}`;
  const change = (now / before - 1) * 100;
  return `${now} (${change > 0 ? "+" : ""}${change.toFixed(1)}%)`;
}

export function formatToolReport(
  report: ToolReport,
  current: ToolMeasurementSet,
  reference?: ToolMeasurementSet,
) {
  const mac = current.platform === "darwin" && current.arch === "arm64";
  const linux = current.platform === "linux" && current.arch === "x64";
  const hasHostBaseline =
    reference !== undefined ||
    (mac && report.cases.every((c) => c.spec.macOS !== undefined)) ||
    (linux && report.cases.every((c) => c.spec.linux !== undefined));

  const referenceLabel = reference
    ? `main at ${reference.revision}`
    : hasHostBaseline
      ? mac
        ? `recorded macOS baseline (${baselineRevision}, Apple M4 Pro)`
        : `recorded Linux baseline (${baselineRevision}, AMD EPYC 9V45)`
      : "explicit warm p95 budgets only (no recorded baseline for this host yet)";

  const rows = report.cases.map((entry) => {
    const { row, spec } = entry;
    const refRow = reference?.cases.get(entry.key);
    const recorded = mac ? spec.macOS : linux ? spec.linux : undefined;
    const medianCell = formatChange(
      row.median_ms,
      refRow?.median_ms ?? recorded?.medianMs,
    );
    const p95Base = formatChange(row.p95_ms, refRow?.p95_ms ?? recorded?.p95Ms);
    const p95Cell = entry.budgetMiss ? `**${p95Base}**` : p95Base;
    const queueCell = formatChange(
      row.queue_p95_ms,
      refRow?.queue_p95_ms ?? recorded?.queueP95Ms,
    );
    const helperCell =
      row.helper_peak_MiB === null ? "n/a" : String(row.helper_peak_MiB);
    const status = entry.budgetMiss
      ? "BUDGET MISS"
      : entry.bytesExceeded
        ? "BYTES"
        : "pass";
    return `| ${entry.key} | ${row.first_use_ms} | ${medianCell} | ${p95Cell} | ${entry.budgetMs} | ${queueCell} | ${row.scanned_B} | ${row.Bun_peak_MiB} | ${helperCell} | ${status}${entry.notes.length ? ` (${entry.notes.join(", ")})` : ""} |`;
  });

  return `## Tool screening budgets: ${report.budgetMisses.length} budget misses, ${report.flagged.length} cases to investigate

${current.revision} vs ${referenceLabel} on ${current.platform}/${current.arch}.
Current: ${current.environment}.${reference ? ` Reference: ${reference.environment}.` : ""}

First-use latency is measured separately on a fresh ready helper before warmups. Bold p95 values exceed the explicit warm p95 budget. Budget misses are reported separately from correctness failures and do not gate PRs on host speed.

| Case | First-use ms | Median ms | Warm p95 ms | Budget ms | Queue p95 ms | Scanned B | Bun MiB | Helper MiB | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
${rows.join("\n")}`;
}

if (import.meta.main) {
  const currentPath = process.argv[2];
  if (!currentPath)
    throw new Error("Usage: tool-report.ts <current.jsonl> [main.jsonl]");
  const current = parseToolMeasurements(
    readFileSync(currentPath, "utf8"),
    currentPath,
  );
  const referencePath = process.argv[3];
  const reference = referencePath
    ? parseToolMeasurements(readFileSync(referencePath, "utf8"), referencePath)
    : undefined;
  const report = scoreToolReport(current, toolBaselines, reference);
  console.log(formatToolReport(report, current, reference));
}
