import { mkdtempDisposableSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import {
  helperP95Ms,
  limits,
  linuxPeak,
  repetitions,
  requests,
  summarize,
  warmups,
} from "./benchmark.ts";
import { engines, executable, versions } from "./cli.ts";
import { patterns } from "./patterns.ts";
import { checkIntegrations } from "./stable.ts";
import { startWorker } from "./worker.ts";

const families = [
  [
    "source",
    "const headers = { Authorization: `Bearer ${process.env.API_TOKEN}` };\nawait fetch(url, { headers });\n",
    patterns[1],
  ],
  [
    "dependency",
    "  '@example/auth-client@1.0.0':\n    dependencies:\n      token-cache: 2.1.0\n      registry-url: 3.0.0\n",
    patterns[0],
  ],
  [
    "log",
    '{"service":"auth-proxy","path":"/v1/tokens/verify","client_id":"svc-web","key_id":"kid-1","header":"Authorization: Bearer [none]"}\n',
    patterns[2],
  ],
  [
    "config",
    "DATABASE_URL=placeholder\nAWS_ACCESS_KEY_ID=placeholder\nAWS_SECRET_ACCESS_KEY=placeholder\nGITHUB_TOKEN=ghp_example_placeholder\nSTRIPE_PUBLISHABLE_KEY=pk_test_example\nOPENAI_API_KEY=sk-example-placeholder\nSLACK_WEBHOOK_URL=https://hooks.example.com/services/T000/B000/XXXX\nJWT_SECRET=local-dev-placeholder\nSENTRY_DSN=placeholder\n",
    patterns[4],
  ],
] as const;

const prose = requests().workloads.filter(({ input }) => input.length > 1);
const workloads = [
  ...prose.map(({ input, expected, markerLine }) => ({
    name: "prose",
    input,
    expected,
    marked: markerLine !== undefined,
  })),
  ...families.flatMap(([name, line, [, marker]]) =>
    [1024, 65536, 1024 ** 2].flatMap((size) =>
      [false, true].map((marked) => {
        const suffix = `\ntoken = ${marked ? marker : "placeholder"}\n`;
        const length = size - suffix.length;
        const body = line
          .repeat(Math.floor(length / line.length))
          .padEnd(length, " ");
        const input = body + suffix;
        if (Buffer.byteLength(input) !== size)
          throw new Error("Incorrect input size");
        return {
          name,
          input,
          marked,
          expected: marked ? body + "\ntoken = [REDACTED]\n" : input,
        };
      }),
    ),
  ),
];

type Workload = (typeof workloads)[number];
type Worker = ReturnType<typeof startWorker>;

const control = workloads.find(
  (w) => w.name === "prose" && w.input.length === 1024 && !w.marked,
)!;
const marker = workloads.find(
  (w) => w.name === "prose" && w.input.length === 1024 && w.marked,
)!;
const novel = workloads.find(
  (w) => w.name === "config" && w.input.length === 1024 && !w.marked,
)!;

async function scan(worker: Worker, w: Workload) {
  const start = performance.now();
  const output = await worker.redact(w.input);
  const ms = performance.now() - start;
  if (output !== w.expected)
    throw new Error(
      `Incorrect ${w.name} result (${w.input.length} bytes, marked=${w.marked})`,
    );
  return ms;
}

using root = mkdtempDisposableSync(join(tmpdir(), "engine-costs-"));
const cwd = root.path;
const options = { cwd, env: { HOME: cwd, TMPDIR: cwd } };
const variants = engines.flatMap((engine) =>
  [false, true].map((precompile) => ({
    engine,
    mode: precompile ? "precompile" : "lazy",
    command: [
      executable("TEST_HELPER"),
      engine,
      ...(precompile ? ["precompile"] : []),
    ],
    ready: [] as number[],
    firstUse: [] as number[],
    warm: workloads.map(() => [] as number[]),
    peak: 0,
  })),
);
type Variant = (typeof variants)[number];

async function startup(v: Variant, prefix: string[] = []) {
  const start = performance.now();
  const worker = startWorker(options, [...prefix, ...v.command], 15000);
  let ready, firstUse, peak;
  try {
    await scan(worker, marker);
    await scan(worker, control);
    ready = performance.now() - start;
    firstUse = await scan(worker, novel);
  } finally {
    peak = await worker.close();
  }
  return { ready, firstUse, peak };
}

// Rotate the first variant each round. Only one request runs at a time.
async function rounds(
  run: (variant: Variant, record: boolean) => Promise<void>,
) {
  for (let i = 0; i < warmups + repetitions; i++) {
    const offset = i % variants.length;
    for (const v of [...variants.slice(offset), ...variants.slice(0, offset)])
      await run(v, i >= warmups);
  }
}

async function cycle(worker: Worker, v: Variant, record: boolean) {
  for (const [i, w] of workloads.entries()) {
    const ms = await scan(worker, w);
    if (record) v.warm[i]!.push(ms);
  }
}

function report(
  v: Variant,
  phase: "ready" | "first-use" | "warm",
  w: Workload,
  times: number[],
) {
  if (times.length !== repetitions) throw new Error("Missing samples");
  const bytes =
    Buffer.byteLength(w.input) +
    (phase === "ready" ? Buffer.byteLength(control.input) : 0);
  const s = summarize(
    times.map((ms) => ({ ms, peakBytes: v.peak })),
    bytes,
    { phase: phase === "ready" ? "first" : phase },
  );
  console.log(
    v.engine,
    v.mode,
    phase,
    w.name,
    bytes,
    phase === "ready" ? "both" : w.marked ? "marker" : "clean",
    s.median.toFixed(3),
    s.p95.toFixed(3),
    phase === "warm" ? s.rate.toFixed(2) : "-",
    phase === "warm" ? s.mibPerSecond.toFixed(2) : "-",
    s.peak.toFixed(2),
    s.budget,
  );
}

await checkIntegrations();
console.log(
  JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model,
    bun: Bun.version,
    betterleaks: versions.betterleaks,
    warmups,
    repetitions,
    limits,
    helperP95Ms,
  }),
);
console.log(
  "engine mode phase workload bytes input median_ms p95_ms scans/s MiB/s peak_MiB budget",
);
await rounds(async (v, record) => {
  const { ready, firstUse, peak } = await startup(v);
  if (!record) return;
  v.ready.push(ready);
  v.firstUse.push(firstUse);
  const rss =
    process.platform === "linux"
      ? await linuxPeak(
          cwd,
          async (prefix) => {
            await startup(v, prefix);
          },
          "10s",
        )
      : peak;
  v.peak = Math.max(v.peak, rss);
});
for (const v of variants) {
  report(v, "ready", marker, v.ready);
  report(v, "first-use", novel, v.firstUse);
}

const workers = new Map<Variant, Worker>();
try {
  for (const v of variants)
    workers.set(v, startWorker(options, v.command, 15000));
  await rounds((v, record) => cycle(workers.get(v)!, v, record));
} finally {
  await Promise.all(
    Array.from(workers, async ([v, worker]) => {
      v.peak = await worker.close();
    }),
  );
}
for (const v of variants) {
  if (process.platform === "linux") {
    v.peak = await linuxPeak(
      cwd,
      async (prefix) => {
        const worker = startWorker(options, [...prefix, ...v.command], 15000);
        try {
          for (let i = 0; i < warmups + repetitions; i++)
            await cycle(worker, v, false);
        } finally {
          await worker.close();
        }
      },
      "900s",
    );
  }
  workloads.forEach((w, i) => report(v, "warm", w, v.warm[i]!));
}
