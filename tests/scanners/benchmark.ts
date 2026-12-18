import { mkdtempDisposableSync, readFileSync, unlinkSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticMarkers } from "../screening-corpus.ts";
import {
  checkVersion,
  detector,
  executable,
  invoke,
  redactedText,
  redactor,
  report,
  scanners,
  versionCommand,
  versions,
  type Scanner,
} from "./cli.ts";

const MiB = 1024 ** 2;
export const warmups = 3;
export const repetitions = 50;
export const limits = {
  routine: { p95Ms: 50, scansPerSecond: 20 },
  long: { p95Ms: 250, mibPerSecond: 4 },
  peakMiB: 128,
};
export const helperP95Ms = { first: 500, routine: 5, long: 25 };

export type Sample = { ms: number; peakBytes: number };

export function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

export function summarize(
  samples: Sample[],
  bytes: number,
  {
    baseline,
    phase = "cli",
  }: {
    baseline?: Sample[] | undefined;
    phase?: "cli" | "first" | "first-use" | "warm";
  } = {},
) {
  const times = samples.map((s) => s.ms);
  const p95 = times.toSorted((a, b) => a - b)[
    Math.ceil(times.length * 0.95) - 1
  ]!;
  const rate = (1000 * samples.length) / times.reduce((sum, t) => sum + t, 0);
  const peak = Math.max(...samples.map((s) => s.peakBytes)) / MiB;
  const mibPerSecond = (rate * bytes) / MiB;
  const long = bytes === MiB;
  const size = long ? "long" : "routine";
  const target =
    phase === "cli"
      ? limits[size].p95Ms
      : helperP95Ms[phase === "first" ? "first" : size];
  const misses = [];
  if (p95 > target) misses.push("p95");
  // Startup and first use are isolated probes, not sustained scans.
  if (
    (phase === "cli" || phase === "warm") &&
    (long
      ? mibPerSecond < limits.long.mibPerSecond
      : rate < limits.routine.scansPerSecond)
  )
    misses.push("throughput");
  if (peak > limits.peakMiB) misses.push("memory");
  return {
    median: median(times),
    p95,
    rate,
    peak,
    mibPerSecond,
    // Pair within each round. Negative differences are possible under noise.
    extra: baseline && median(times.map((t, i) => t - baseline[i]!.ms)),
    budget: bytes > 1 ? misses.join("+") || "pass" : "control",
  };
}

function workload(input: string) {
  const marker = syntheticMarkers[0];
  return {
    input,
    expected: input.replace(marker, "[REDACTED]"),
    markerLine: input.includes(marker)
      ? input.split("\n").length - 1
      : undefined,
  };
}

function request(bytes: number, flagged: boolean) {
  const marker = syntheticMarkers[0];
  const line = "The parser handles another line of input.\n";
  const suffix = `\ntoken = ${flagged ? marker : "placeholder"}\n`;
  const input =
    line
      .repeat(Math.ceil(bytes / line.length))
      .slice(0, bytes - suffix.length) + suffix;
  if (Buffer.byteLength(input) !== bytes)
    throw new Error("Incorrect request size");
  const result = workload(input);
  if ((result.markerLine !== undefined) !== flagged)
    throw new Error("Incorrect benchmark marker");
  return result;
}

type Operation = "version" | "detect" | "redact";
type Workload = ReturnType<typeof workload>;

export function verify(
  scanner: Scanner,
  operation: Operation,
  { expected, markerLine }: Workload,
  result: { code: number; output: string },
) {
  if (operation === "version") return checkVersion(scanner, result);
  if (operation === "redact") {
    if (redactedText(result) !== expected)
      throw new Error("Incorrect benchmark redaction");
    return;
  }
  const found = report(scanner, result);
  if (
    found.length !== (markerLine === undefined ? 0 : 1) ||
    (markerLine !== undefined &&
      (found[0]?.rule !== "github-pat" ||
        found[0].start !== markerLine ||
        found[0].end !== markerLine))
  )
    throw new Error("Incorrect benchmark detection");
}

export function series(
  scanner: Scanner,
  operation: Operation,
  command: string[],
  workloads: Workload[],
) {
  return workloads.map((workload) => ({
    scanner,
    operation,
    command,
    workload,
    samples: [] as Sample[],
  }));
}

// On Linux, Bun's resident pages before exec can set a floor on child peak RSS.
// Measure a fresh scanner under a small parent, outside the latency pass.
export async function linuxPeak(
  cwd: string,
  run: (prefix: string[]) => Promise<void>,
  deadline = "5s",
) {
  const rss = join(cwd, "peak-kib");
  const prefix = [
    // Kill the whole measurement group before invoke's own deadline.
    executable("TEST_TIMEOUT"),
    "-s",
    "KILL",
    deadline,
    executable("TEST_TIME"),
    "-q",
    "-f",
    "%M",
    "-o",
    rss,
  ];
  await run(prefix);
  const kib = Number(readFileSync(rss, "utf8"));
  unlinkSync(rss);
  if (!Number.isSafeInteger(kib) || kib <= 0)
    throw new Error("Invalid GNU time peak RSS");
  return kib * 1024;
}

export async function measureLinuxMemory(
  cwd: string,
  runs: ReturnType<typeof series>,
) {
  const options = { cwd, env: { HOME: cwd, TMPDIR: cwd } };
  for (const run of runs) {
    for (const sample of run.samples) {
      sample.peakBytes = await linuxPeak(cwd, async (prefix) => {
        const result = await invoke(
          options,
          [...prefix, ...run.command],
          run.workload.input,
          10000,
        );
        verify(run.scanner, run.operation, run.workload, result);
      });
    }
  }
}

export function requests() {
  const empty = workload("");
  const workloads = [
    empty,
    workload("x"),
    ...[1024, 65536, MiB].flatMap((bytes) => [
      request(bytes, false),
      request(bytes, true),
    ]),
  ];
  return { empty, workloads };
}

export async function measureCli(
  options: Parameters<typeof invoke>[0],
  run: ReturnType<typeof series>[number],
  record: boolean,
) {
  const start = performance.now();
  const result = await invoke(options, run.command, run.workload.input);
  const ms = performance.now() - start;
  verify(run.scanner, run.operation, run.workload, result);
  const { peakBytes } = result;
  if (!peakBytes || !Number.isFinite(peakBytes) || peakBytes < 0)
    throw new Error("Missing child peak RSS");
  if (record) run.samples.push({ ms, peakBytes });
}

async function benchmark() {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-costs-"));
  const cwd = root.path;
  const options = { cwd, env: { HOME: cwd, TMPDIR: cwd } };
  const { empty, workloads } = requests();
  const groups = [
    ...scanners.map((scanner) =>
      series(scanner, "version", versionCommand(scanner), [empty]),
    ),
    ...scanners.map((scanner) =>
      series(scanner, "detect", detector(scanner), workloads),
    ),
    series("betterleaks", "redact", redactor(), workloads),
  ];
  const runs = groups.flat();
  for (let round = -warmups; round < repetitions; round++) {
    for (const run of runs) {
      await measureCli(options, run, round >= 0);
    }
    runs.reverse();
  }

  const linux = process.platform === "linux";
  if (linux) await measureLinuxMemory(cwd, runs);

  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpu: cpus()[0]?.model,
      bun: Bun.version,
      versions,
      warmups,
      repetitions,
      peakRSS: linux ? "GNU time, separate pass" : "Bun child.resourceUsage",
      limits,
    }),
  );
  console.log(
    "scanner operation bytes input median_ms p95_ms extra_ms scans/s MiB/s peak_MiB budget",
  );
  for (const group of groups) {
    const tiny = group.find((r) => r.workload.input.length === 1);
    for (const { scanner, operation, workload, samples } of group) {
      const bytes = Buffer.byteLength(workload.input);
      const stats = summarize(samples, bytes, {
        baseline: bytes > 1 ? tiny?.samples : undefined,
      });
      console.log(
        scanner,
        operation,
        bytes,
        workload.markerLine === undefined ? "clean" : "marker",
        stats.median.toFixed(2),
        stats.p95.toFixed(2),
        stats.extra?.toFixed(2) ?? "-",
        stats.rate.toFixed(2),
        stats.mibPerSecond.toFixed(3),
        stats.peak.toFixed(2),
        stats.budget,
      );
    }
  }
}

if (import.meta.main) await benchmark();
