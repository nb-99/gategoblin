import { mkdtempDisposableSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import {
  helperP95Ms,
  limits,
  linuxPeak,
  measureCli,
  measureLinuxMemory,
  repetitions,
  requests,
  series,
  summarize,
  warmups,
  type Sample,
} from "./benchmark.ts";
import {
  detector,
  engines,
  executable,
  redactor,
  versionCommand,
  versions,
  type Engine,
  type Environment,
} from "./cli.ts";
import { checkIntegrations } from "./stable.ts";
import { startWorker } from "./worker.ts";

type Workload = ReturnType<typeof requests>["empty"];
type Worker = ReturnType<typeof startWorker>;

async function measureRequest(
  worker: Worker,
  workload: Workload,
  start = performance.now(),
) {
  const text = await worker.redact(workload.input);
  const ms = performance.now() - start;
  if (text !== workload.expected) throw new Error("Incorrect helper redaction");
  return ms;
}

async function evaluate(options: Environment, engine: Engine) {
  const { empty, workloads } = requests();
  const cli = (operation: "version" | "detect" | "redact", command: string[]) =>
    series(
      "betterleaks",
      operation,
      command,
      operation === "version" ? [empty] : workloads,
    );
  const version = cli("version", versionCommand("betterleaks"));
  const detect = cli("detect", detector("betterleaks", engine));
  const redact = cli("redact", redactor(engine));
  const command = [executable("TEST_HELPER"), engine];
  const first = redact.find(
    ({ workload }) =>
      workload.input.length === 1024 && workload.markerLine !== undefined,
  );
  if (!first) throw new Error("Missing first request");
  const cold: Sample[] = [];
  const firstRequest = async (prefix: string[] = []) => {
    const start = performance.now();
    const fresh = startWorker(
      options,
      [...prefix, ...command],
      prefix.length ? 10000 : 5000,
    );
    let ms: number;
    let peakBytes: number;
    try {
      ms = await measureRequest(fresh, first.workload, start);
    } finally {
      peakBytes = await fresh.close();
    }
    return { ms, peakBytes };
  };
  const warm = redact.map((run) => ({ run, times: [] as number[] }));
  const worker = startWorker(options, command);
  let peakBytes: number;
  try {
    // One live worker sees the whole session. Alternate which side of each
    // redaction pair runs first, never benchmarking concurrent scans.
    for (let round = -warmups; round < repetitions; round++) {
      const record = round >= 0;
      const initial = await firstRequest();
      if (record) cold.push(initial);
      for (const run of [...version, ...detect])
        await measureCli(options, run, record);
      for (const { run, times } of warm) {
        if (round % 2 === 0) await measureCli(options, run, record);
        const ms = await measureRequest(worker, run.workload);
        if (record) times.push(ms);
        if (round % 2 !== 0) await measureCli(options, run, record);
      }
    }
  } finally {
    peakBytes = await worker.close();
  }

  if (process.platform === "linux") {
    await measureLinuxMemory(options.cwd, [...version, ...detect, ...redact]);
    for (const sample of cold)
      sample.peakBytes = await linuxPeak(options.cwd, async (prefix) => {
        await firstRequest(prefix);
      });
    peakBytes = await linuxPeak(
      options.cwd,
      async (prefix) => {
        // Let GNU timeout terminate the measurement group before the client expires.
        const measured = startWorker(options, [...prefix, ...command], 125000);
        try {
          for (let i = 0; i < warmups + repetitions; i++)
            for (const w of workloads) await measureRequest(measured, w);
        } finally {
          await measured.close();
        }
      },
      "120s",
    );
  }
  // Report a session-wide high-water mark, never an inferred per-message RSS.
  const samples = (times: number[]) => times.map((ms) => ({ ms, peakBytes }));
  const rows: string[] = [];
  function row(
    name: "version" | "detect" | "redact" | "cli" | "first" | "warm",
    w: Workload,
    values: Sample[],
    reference?: Sample[],
  ) {
    const bytes = Buffer.byteLength(w.input);
    const phase = name === "first" || name === "warm" ? name : "cli";
    const s = summarize(values, bytes, { phase });
    const fields = [
      engine,
      name,
      bytes,
      w.markerLine === undefined ? "clean" : "marker",
      s.median.toFixed(3),
      s.p95.toFixed(3),
      s.rate.toFixed(2),
      s.mibPerSecond.toFixed(3),
      s.peak.toFixed(2),
      s.budget,
    ];
    if (reference) {
      const base = summarize(reference, bytes);
      fields.push((base.p95 - s.p95).toFixed(3), (base.p95 / s.p95).toFixed(2));
    }
    rows.push(fields.join(" "));
  }
  for (const run of [...version, ...detect])
    row(run.operation, run.workload, run.samples);
  row("first", first.workload, cold, first.samples);
  for (const { run, times } of warm) {
    row("cli", run.workload, run.samples);
    row("warm", run.workload, samples(times), run.samples);
  }
  return rows;
}

using root = mkdtempDisposableSync(join(tmpdir(), "stable-costs-"));
const cwd = root.path;
await checkIntegrations();
console.log(
  JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpu: cpus()[0]?.model,
    bun: Bun.version,
    betterleaks: versions.betterleaks,
    peakRSS:
      process.platform === "linux"
        ? "GNU time, separate pass"
        : "Bun child.resourceUsage",
    workers: 2,
    warmups,
    repetitions,
    limits,
    helperP95Ms,
  }),
);
console.log(
  "engine operation bytes input median_ms p95_ms scans/s MiB/s peak_MiB budget saved_p95_ms speedup_p95",
);
for (const engine of engines) {
  const rows = await evaluate({ cwd, env: { HOME: cwd, TMPDIR: cwd } }, engine);
  console.log(rows.join("\n"));
}
