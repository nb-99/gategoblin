import { deepStrictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import type { ScanTiming } from "../../src/diagnostics.ts";
import { registerToolScreening } from "../../src/adapters/opencode/tools.ts";
import { createScanner } from "../../src/adapters/scanner/service.ts";
import { startHelper } from "../../src/adapters/scanner/transport.ts";
import { syntheticMarkers } from "../screening-corpus.ts";
import { median, repetitions, warmups } from "./benchmark.ts";
import { executable, versions } from "./cli.ts";

const KiB = 1024;
const MiB = KiB * KiB;
const probe = "short scan";
const output = process.env.TOOL_RESULTS;
const blockedMessage =
  "Revise the tool name or arguments to remove flagged values.";

export type ToolHook = "execute.before" | "execute.after";
export type ToolWorkload = "control" | "yaml" | "rows" | "multiblock";
export type ToolOutcome = "clean" | "marked" | "split" | "repeat";

export type ToolCaseSpec = {
  hook: ToolHook;
  workload: ToolWorkload;
  outcome: ToolOutcome;
};

export const toolCases: readonly ToolCaseSpec[] = [
  { hook: "execute.before", workload: "control", outcome: "clean" },
  { hook: "execute.before", workload: "control", outcome: "marked" },
  { hook: "execute.before", workload: "yaml", outcome: "clean" },
  { hook: "execute.before", workload: "yaml", outcome: "marked" },
  { hook: "execute.before", workload: "rows", outcome: "clean" },
  { hook: "execute.before", workload: "rows", outcome: "marked" },
  { hook: "execute.after", workload: "control", outcome: "clean" },
  { hook: "execute.after", workload: "control", outcome: "marked" },
  { hook: "execute.after", workload: "yaml", outcome: "clean" },
  { hook: "execute.after", workload: "yaml", outcome: "marked" },
  { hook: "execute.after", workload: "rows", outcome: "clean" },
  { hook: "execute.after", workload: "rows", outcome: "marked" },
  { hook: "execute.after", workload: "multiblock", outcome: "clean" },
  { hook: "execute.after", workload: "multiblock", outcome: "marked" },
  { hook: "execute.after", workload: "multiblock", outcome: "split" },
  { hook: "execute.after", workload: "multiblock", outcome: "repeat" },
];

export function caseKey({ hook, workload, outcome }: ToolCaseSpec) {
  return `${hook} ${workload} ${outcome}`;
}

export type ToolVerification = {
  hook: ToolHook;
  workload: ToolWorkload;
  outcome: ToolOutcome;
  inputBytes: number;
  scannedBytes: number;
  attempts: number;
  firstUseMs: number;
  warmMs: number;
};

function report(row: Record<string, string | number | null>) {
  console.log(...Object.values(row).map((value) => value ?? "-"));
  if (output) appendFileSync(output, JSON.stringify(row) + "\n");
}

function nearestRankP95(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return Number(sorted[Math.ceil(0.95 * sorted.length) - 1]!.toFixed(2));
}

// Each case runs in its own client with one live child. Read its high-water
// mark after the last trial, before closing the scanner.
function helperPeakMiB() {
  if (process.platform !== "linux") return null;
  try {
    const child = readFileSync(
      `/proc/self/task/${process.pid}/children`,
      "utf8",
    ).trim();
    if (!/^\d+$/.test(child)) return null;
    const status = readFileSync(`/proc/${child}/status`, "utf8");
    const peak = /^VmHWM:\s+(\d+) kB$/m.exec(status);
    return peak ? Number((Number(peak[1]) / KiB).toFixed(1)) : null;
  } catch {
    return null;
  }
}

const marker = syntheticMarkers[0];
const contextual = createHash("sha256")
  .update("tool-benchmark-contextual")
  .digest("base64url")
  .slice(0, 24);

const yamlLine =
  "  env:\n    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}\n    OPENAI_API_KEY: placeholder\n    NODE_ENV: production\n    LOG_LEVEL: info\n";

function buildYamlBody() {
  return yamlLine.repeat(Math.floor((2 * MiB) / yamlLine.length));
}

const rowTemplate = {
  GITHUB_TOKEN: "ghp_example_placeholder",
  AWS_SECRET_ACCESS_KEY: "placeholder",
};

function buildRows(marked: boolean) {
  const rows = Array.from({ length: 10_000 }, () => ({ ...rowTemplate }));
  if (marked) rows[rows.length - 1] = { ...rowTemplate, GITHUB_TOKEN: marker };
  return rows;
}

const blockLine =
  "status: ok; service: worker; region: eu-central; detail: routine check passed.\n";

function multiblockTexts(outcome: ToolOutcome) {
  const blockFill = blockLine.repeat(Math.ceil((4 * KiB) / blockLine.length));
  const texts = Array.from(
    { length: 8 },
    (_, index) => `Block ${index}:\n${blockFill}`,
  );
  switch (outcome) {
    case "clean":
      return {
        input: texts,
        expected: texts,
      };
    case "marked": {
      const input = [...texts];
      const expected = [...texts];
      input[4] = `${texts[4]!}token = ${marker}\n`;
      expected[4] = `${texts[4]!}token = [REDACTED]\n`;
      return { input, expected };
    }
    case "split": {
      const input = [...texts];
      input[3] = `${texts[3]!}token = ${marker.slice(0, 14)}`;
      input[4] = `${marker.slice(14)}\n${texts[4]!}`;
      const joined = input.join("").replace(marker, "[REDACTED]");
      return { input, expected: [joined] };
    }
    case "repeat": {
      const input = [...texts];
      const expected = [...texts];
      input[5] = `${texts[5]!}value: ${contextual}\n`;
      expected[5] = `${texts[5]!}value: [REDACTED]\n`;
      return { input, expected };
    }
  }
}

type BeforeFixture = {
  hook: "execute.before";
  inputBytes: number;
  expectedOutcome: "clean" | "withheld";
  createEvent: () => {
    tool: string;
    codemode: boolean;
    input: Record<string, unknown>;
  };
  verify: (
    event: { input: Record<string, unknown> },
    originalInput: Record<string, unknown>,
    error: unknown,
  ) => void;
};

type AfterResult = {
  content: string | Array<{ type: "text"; text: string }>;
  output?: unknown;
  metadata?: Record<string, unknown>;
};

type AfterFixture = {
  hook: "execute.after";
  inputBytes: number;
  expectedOutcome: "clean" | "redacted";
  createEvent: () => { status: "completed"; result: AfterResult };
  verify: (event: { result: AfterResult }) => void;
};

function buildFixture(spec: ToolCaseSpec): BeforeFixture | AfterFixture {
  const { hook, workload, outcome } = spec;
  if (hook === "execute.before") {
    let tool = "read";
    let input: Record<string, unknown>;
    switch (workload) {
      case "control":
        input =
          outcome === "clean"
            ? { path: "src/config.ts", line: 12 }
            : { path: "src/config.ts", token: marker };
        break;
      case "yaml": {
        const yamlBody = buildYamlBody();
        tool = "write";
        input = {
          path: "ci.yml",
          content:
            outcome === "clean" ? yamlBody : `${yamlBody}token = ${marker}\n`,
        };
        break;
      }
      case "rows":
        tool = "import_rows";
        input = { rows: buildRows(outcome !== "clean") };
        break;
      case "multiblock":
        throw new Error("multiblock is only defined for execute.after");
    }
    const inputJson = JSON.stringify(input);
    const inputBytes = Buffer.byteLength(inputJson);
    const inputDigest = createHash("sha256").update(inputJson).digest("hex");
    return {
      hook: "execute.before",
      inputBytes,
      expectedOutcome: outcome === "clean" ? "clean" : "withheld",
      createEvent: () => ({ tool, codemode: false, input }),
      verify(event, originalInput, error) {
        if (outcome === "clean") {
          if (error !== undefined)
            throw new Error(`Unexpected rejection in ${caseKey(spec)}`);
          if (event.input !== originalInput)
            throw new Error(`Input reference changed in ${caseKey(spec)}`);
          if (
            createHash("sha256")
              .update(JSON.stringify(event.input))
              .digest("hex") !== inputDigest
          )
            throw new Error(`Input mutated in ${caseKey(spec)}`);
          return;
        }
        if (!(error instanceof Error) || error.message !== blockedMessage)
          throw new Error(`Expected blocked refusal in ${caseKey(spec)}`);
      },
    };
  }

  let result: AfterResult;
  let expected: AfterResult;
  switch (workload) {
    case "control": {
      const text =
        outcome === "clean"
          ? "Read src/config.ts (12 lines).\n"
          : `Read src/config.ts: token = ${marker}\n`;
      result = { content: text };
      expected = {
        content: [
          {
            type: "text",
            text:
              outcome === "clean"
                ? text
                : "Read src/config.ts: token = [REDACTED]\n",
          },
        ],
      };
      break;
    }
    case "yaml": {
      const yamlBody = buildYamlBody();
      const text =
        outcome === "clean" ? yamlBody : `${yamlBody}token = ${marker}\n`;
      const metadata = { path: "ci.yml" };
      result = { content: text, metadata };
      expected =
        outcome === "clean"
          ? {
              content: [{ type: "text", text: yamlBody }],
              metadata: { ...metadata },
            }
          : {
              content: [
                {
                  type: "text",
                  text: `${yamlBody}token = [REDACTED]\n`,
                },
              ],
            };
      break;
    }
    case "rows": {
      const summary = "Loaded 10000 configuration rows.";
      const rows = buildRows(outcome !== "clean");
      result = {
        content: summary,
        output: { rows },
      };
      expected =
        outcome === "clean"
          ? {
              content: [{ type: "text", text: summary }],
              output: { rows },
            }
          : {
              content: [{ type: "text", text: summary }],
            };
      break;
    }
    case "multiblock": {
      const blocks = multiblockTexts(outcome);
      const metadata =
        outcome === "repeat"
          ? {
              source: "tool-bench",
              command: `token = "${contextual}"`,
              durationMs: 12,
            }
          : {
              source: "tool-bench",
              command: "check --all",
              durationMs: 12,
            };
      const structuredOutput =
        outcome === "repeat"
          ? { summary: "ok", items: 8, trace: contextual }
          : { summary: "ok", items: 8, trace: "routine" };
      result = {
        content: blocks.input.map((text) => ({ type: "text" as const, text })),
        metadata,
        output: structuredOutput,
      };
      const expectedContent = blocks.expected.map((text) => ({
        type: "text" as const,
        text,
      }));
      expected =
        outcome === "clean"
          ? {
              content: expectedContent,
              metadata: { ...metadata },
              output: { ...structuredOutput },
            }
          : { content: expectedContent };
      break;
    }
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(result));
  const expectedDigest = createHash("sha256")
    .update(JSON.stringify(expected))
    .digest("hex");
  return {
    hook: "execute.after",
    inputBytes,
    expectedOutcome: outcome === "clean" ? "clean" : "redacted",
    createEvent: () => ({ status: "completed", result }),
    verify(event) {
      deepStrictEqual(event.result, expected);
      if (
        createHash("sha256")
          .update(JSON.stringify(event.result))
          .digest("hex") !== expectedDigest
      )
        throw new Error(`Result mutated in ${caseKey(spec)}`);
    },
  };
}

export async function measure(
  spec: ToolCaseSpec,
  mode: "benchmark" | "verify" = "benchmark",
): Promise<ToolVerification | undefined> {
  const fixture = buildFixture(spec);
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  let active = false;
  let trialBytes = 0;
  let trialTimings: ScanTiming[] = [];

  const scanner = createScanner({
    binary: executable("GATEGOBLIN_TEST_SCANNER"),
    diagnostics: {
      record(timing) {
        if (active) trialTimings.push(timing);
      },
    },
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(input, reuse) {
          const reply = await helper.scan(input, reuse);
          if (active && input !== probe) trialBytes += reply.bytes.length;
          return reply;
        },
      };
    },
  });

  try {
    if ((await scanner.screen("content", [probe])).kind !== "clean")
      throw new Error("Readiness failed");
    await registerToolScreening(
      {
        hook(name: string, fn: (event: unknown) => Promise<void>) {
          hooks.set(name, fn);
        },
      } as Parameters<typeof registerToolScreening>[0],
      scanner,
    );
    const handler = hooks.get(fixture.hook);
    if (!handler) throw new Error(`Missing hook: ${fixture.hook}`);

    async function runTrial(withProbe: boolean) {
      trialBytes = 0;
      trialTimings = [];
      active = true;
      let elapsed: number;
      const short = withProbe
        ? Bun.sleep(1).then(() => scanner.screen("content", [probe]))
        : undefined;
      if (fixture.hook === "execute.before") {
        const event = fixture.createEvent();
        const originalInput = event.input;
        let caught: unknown;
        const start = performance.now();
        try {
          await handler!(event);
        } catch (error) {
          caught = error;
        }
        elapsed = performance.now() - start;
        const probeReply = short ? await short : undefined;
        active = false;
        if (
          probeReply &&
          (probeReply.kind !== "clean" || probeReply.text !== probe)
        )
          throw new Error(`Short probe failed in ${caseKey(spec)}`);
        fixture.verify(event, originalInput, caught);
      } else {
        const event = fixture.createEvent();
        const start = performance.now();
        await handler!(event);
        elapsed = performance.now() - start;
        const probeReply = short ? await short : undefined;
        active = false;
        if (
          probeReply &&
          (probeReply.kind !== "clean" || probeReply.text !== probe)
        )
          throw new Error(`Short probe failed in ${caseKey(spec)}`);
        fixture.verify(event);
      }
      const expectedRecords = withProbe ? 2 : 1;
      if (trialTimings.length !== expectedRecords)
        throw new Error(
          `Expected ${expectedRecords} timing record(s) in ${caseKey(spec)}, got ${trialTimings.length}`,
        );
      const timing = trialTimings[0]!;
      if (timing.attempts !== 1)
        throw new Error(
          `Unexpected attempts (${timing.attempts}) in ${caseKey(spec)}`,
        );
      if (timing.outcome !== fixture.expectedOutcome)
        throw new Error(
          `Unexpected outcome (${timing.outcome}) in ${caseKey(spec)}`,
        );
      const probeTiming = withProbe ? trialTimings[1]! : undefined;
      if (probeTiming) {
        if (probeTiming.attempts !== 1)
          throw new Error(
            `Unexpected probe attempts (${probeTiming.attempts}) in ${caseKey(spec)}`,
          );
        if (probeTiming.outcome !== "clean")
          throw new Error(
            `Unexpected probe outcome (${probeTiming.outcome}) in ${caseKey(spec)}`,
          );
      }
      return {
        ms: elapsed,
        scannedBytes: trialBytes,
        attempts: timing.attempts,
        queueMs: probeTiming ? probeTiming.queueMs : timing.queueMs,
      };
    }

    // Measure first use on the fresh ready helper separately from warm trials.
    const firstUse = await runTrial(false);

    if (mode === "verify") {
      const warm = await runTrial(false);
      return {
        hook: spec.hook,
        workload: spec.workload,
        outcome: spec.outcome,
        inputBytes: fixture.inputBytes,
        scannedBytes: warm.scannedBytes,
        attempts: warm.attempts,
        firstUseMs: Number(firstUse.ms.toFixed(2)),
        warmMs: Number(warm.ms.toFixed(2)),
      };
    }

    for (let i = 0; i < warmups; i++) {
      await runTrial(true);
    }

    const times: number[] = [];
    const queueTimes: number[] = [];
    let totalScannedBytes = 0;
    for (let i = 0; i < repetitions; i++) {
      const trial = await runTrial(true);
      times.push(trial.ms);
      queueTimes.push(trial.queueMs);
      totalScannedBytes += trial.scannedBytes;
    }

    report({
      hook: spec.hook,
      workload: spec.workload,
      outcome: spec.outcome,
      input_B: fixture.inputBytes,
      scanned_B: totalScannedBytes / repetitions,
      attempts: 1,
      first_use_ms: Number(firstUse.ms.toFixed(2)),
      median_ms: Number(median(times).toFixed(2)),
      p95_ms: nearestRankP95(times),
      queue_p95_ms: nearestRankP95(queueTimes),
      queue_max_ms: Number(Math.max(...queueTimes).toFixed(2)),
      Bun_peak_MiB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
      helper_peak_MiB: helperPeakMiB(),
    });
    return undefined;
  } finally {
    await scanner.close();
  }
}

if (import.meta.main && process.argv[2]) {
  await measure({
    hook: process.argv[2] as ToolHook,
    workload: process.argv[3] as ToolWorkload,
    outcome: process.argv[4] as ToolOutcome,
  });
} else if (import.meta.main) {
  const metadata = {
    revision: process.env.TOOL_REVISION,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model,
    bun: Bun.version,
    betterleaks: versions.betterleaks,
    warmups,
    repetitions,
  };
  console.log(metadata);
  if (output) writeFileSync(output, JSON.stringify(metadata) + "\n");
  console.log(
    "hook workload outcome input_B scanned_B attempts first_use_ms median_ms p95_ms queue_p95_ms queue_max_ms Bun_peak_MiB helper_peak_MiB",
  );
  for (const spec of toolCases) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        import.meta.path,
        spec.hook,
        spec.workload,
        spec.outcome,
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (await child.exited) throw new Error(`Failed: ${caseKey(spec)}`);
  }
}
