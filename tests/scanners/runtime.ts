import { heapStats } from "bun:jsc";
import { cpus } from "node:os";
import { render } from "../../src/adapters/scanner/findings.ts";
import { createScanner } from "../../src/adapters/scanner/service.ts";
import { startHelper } from "../../src/adapters/scanner/transport.ts";
import { median, repetitions, requests, warmups } from "./benchmark.ts";
import { executable } from "./cli.ts";
import { patterns } from "./patterns.ts";
import { startWorker } from "./worker.ts";

const binary = executable("GATEGOBLIN_TEST_SCANNER");
const samples = requests().workloads.slice(2);
const MiB = 1024 ** 2;

function client(full: boolean) {
  if (full)
    return startWorker({ cwd: "/", env: {} }, [
      executable("TEST_HELPER"),
      "re2",
    ]);
  const helper = startHelper(binary);
  return {
    redact: async (input: string) => render(input, await helper.scan(input)),
    close: () => helper.close(),
  };
}

// Measure the Bun process in isolation for each protocol and workload.
async function run(full: boolean, index: number) {
  const { input, expected } = samples[index]!;
  const worker = client(full);
  const times: number[] = [];
  try {
    for (let i = -warmups; i < repetitions; i++) {
      const start = performance.now();
      const output = await worker.redact(input);
      const ms = performance.now() - start;
      if (output !== expected) throw new Error("Unexpected redaction");
      if (i >= 0) times.push(ms);
    }
  } finally {
    await worker.close();
  }
  reportLatency(
    full ? "full" : "ranges",
    input.length,
    input === expected ? "clean" : "marked",
    times,
  );
}

function reportLatency(
  mode: string,
  bytes: number,
  kind: string,
  times: number[],
) {
  times.sort((a, b) => a - b);
  console.log(
    mode,
    bytes,
    kind,
    median(times).toFixed(3),
    times[Math.ceil(times.length * 0.95) - 1]!.toFixed(3),
    ((1000 * times.length) / times.reduce((a, b) => a + b)).toFixed(1),
    mode === "full" || mode === "ranges"
      ? (process.resourceUsage().maxRSS / 1024).toFixed(2)
      : "-",
  );
}

async function serviceLatency() {
  const ready: number[] = [];
  const diagnostics = { record() {} };
  for (let i = -warmups; i < repetitions; i++) {
    const start = performance.now();
    const scanner = createScanner({ binary, diagnostics });
    try {
      const result = await scanner.screen("content", ["ready"]);
      const elapsed = performance.now() - start;
      if (result.kind !== "clean" || result.text !== "ready")
        throw new Error("Startup failed");
      if (i >= 0) ready.push(elapsed);
    } finally {
      await scanner.close();
    }
  }
  reportLatency("startup+first", 5, "clean", ready);
  const scanner = createScanner({ binary, diagnostics });
  try {
    for (const { input, expected } of samples) {
      const marked = input !== expected;
      const line =
        '{"service":"auth-proxy","path":"/v1/tokens/verify","client_id":"svc-web","key_id":"kid-1","header":"Authorization: Bearer [none]"}\n';
      const suffix = `\ntoken = ${marked ? patterns[2][1] : "placeholder"}\n`;
      const size = input.length - suffix.length;
      const prefix = line
        .repeat(Math.floor(size / line.length))
        .padEnd(size, " ");
      for (const [name, text, want] of [
        ["service-prose", input, expected],
        [
          "service-log",
          prefix + suffix,
          prefix + (marked ? "\ntoken = [REDACTED]\n" : suffix),
        ],
      ] as const) {
        const times: number[] = [];
        for (let i = -warmups; i < repetitions; i++) {
          const start = performance.now();
          const result = await scanner.screen("content", [text]);
          const elapsed = performance.now() - start;
          if (
            result.kind !== (marked ? "redacted" : "clean") ||
            result.text !== want
          )
            throw new Error("Wrong service result");
          if (i >= 0) times.push(elapsed);
        }
        reportLatency(name, text.length, marked ? "marked" : "clean", times);
      }
    }
  } finally {
    await scanner.close();
  }
}

async function burst(wide: boolean) {
  let active = false;
  let interrupted = false;
  let retries = 0;
  const release = Promise.withResolvers<void>();
  const recovering = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const service = createScanner({
    binary,
    diagnostics: {
      record(t) {
        if (t.attempts === 2) retries++;
      },
    },
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(input) {
          if (active && !interrupted) {
            await release.promise;
            interrupted = true;
            throw new Error("Interrupted");
          }
          if (interrupted) {
            recovering.resolve();
            await resume.promise;
          }
          return helper.scan(input);
        },
      };
    },
  });
  const arrays: WeakRef<string[]>[] = [];
  async function measure() {
    await Bun.sleep(0);
    Bun.gc(true);
    return { heap: heapStats().heapSize, rss: process.memoryUsage.rss() };
  }
  async function exercise(report: (phase: string) => Promise<void>) {
    active = true;
    const pending = Array.from({ length: 32 }, (_, i) => {
      const chunks = Array.from({ length: 1024 }, (_, j) =>
        `${i}:${j}`.padEnd(1024, " "),
      );
      // One non-Latin-1 character can widen the entire joined Bun string.
      if (wide) chunks[1023] = chunks[1023]!.slice(0, -3) + "→";
      arrays.push(new WeakRef(chunks));
      return service.screen("content", chunks);
    });
    for (const phase of ["pending", "recovering"]) {
      await report(phase);
      if (phase === "pending") {
        release.resolve();
        await recovering.promise;
      }
    }
    resume.resolve();
    const results = await Promise.all(pending);
    if (
      retries !== 1 ||
      results.some(
        (r, i) =>
          r.kind !== "clean" ||
          Buffer.byteLength(r.text) !== MiB ||
          !r.text.startsWith(`${i}:0 `),
      )
    )
      throw new Error("Burst did not recover");
  }
  try {
    if ((await service.screen("content", ["ready"])).kind !== "clean")
      throw new Error("Not ready");
    const base = await measure();
    const report = async (phase: string) => {
      const current = await measure();
      console.log(
        wide ? "unicode" : "ascii",
        phase,
        ((current.heap - base.heap) / MiB).toFixed(2),
        ((current.rss - base.rss) / MiB).toFixed(2),
        arrays.filter((ref) => ref.deref()).length,
      );
    };
    await exercise(report);
    await report("drained");
  } finally {
    await service.close();
  }
}

if (process.argv[2])
  await run(process.argv[2] === "full", Number(process.argv[3]));
else {
  console.log(process.platform, cpus()[0]?.model, Bun.version, {
    warmups,
    repetitions,
  });
  console.log("mode bytes input median_ms p95_ms scans/s Bun_peak_MiB");
  for (const i of samples.keys()) {
    for (const mode of i % 2 ? ["ranges", "full"] : ["full", "ranges"]) {
      const child = Bun.spawn(
        [process.execPath, "--no-install", import.meta.path, mode, String(i)],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (await child.exited) throw new Error("Runtime measurement failed");
    }
  }
  await serviceLatency();
  console.log("input phase heap_delta_MiB rss_delta_MiB live_chunk_arrays");
  await burst(false);
  await burst(true);
}
