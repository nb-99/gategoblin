import { readFileSync } from "node:fs";
import { baseline } from "./request-baseline.ts";
import type { Shape } from "./requests.ts";

function measurements(path: string) {
  const [host, ...rows] = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (!host || host.repetitions !== 50 || host.warmups !== 3)
    throw new Error(`Unexpected sampling in ${path}`);
  const revision = host.revision;
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision))
    throw new Error(`Missing revision in ${path}`);
  const cases = new Map(
    rows.map((row) => [[row.route, row.shape, row.mode].join(" "), row]),
  );
  if (cases.size !== rows.length) throw new Error(`Duplicate case in ${path}`);
  return {
    revision,
    platform: host.platform,
    arch: host.arch,
    environment: `${String(host.cpu)}, Bun ${String(host.bun)}, Betterleaks ${String(host.betterleaks)}`,
    trial(key: string) {
      const row = cases.get(key);
      if (!row) throw new Error(`Missing ${key} in ${path}`);
      return (metric: string) => {
        const value = row[metric];
        if (metric === "helper_peak_MiB" && value === null) return NaN;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
          throw new Error(`Invalid ${key} ${metric} in ${path}`);
        return value;
      };
    },
  };
}

const current = measurements(process.argv[2]!);
const main = process.argv[3] ? measurements(process.argv[3]) : undefined;
const { platform, arch, revision } = current;
if (main && (main.platform !== platform || main.arch !== arch))
  throw new Error("Mismatched benchmark platforms");
const mac = platform === "darwin" && arch === "arm64";
if (!mac && !(platform === "linux" && arch === "x64"))
  throw new Error("No baseline for this platform");
const metrics = [
  "median_ms",
  "p95_ms",
  "Bun_peak_MiB",
  "helper_peak_MiB",
  "short_wall_p95_ms",
];
const rows: string[] = [];
let flagged = 0;
for (const route of ["http", "ws"] as const) {
  for (const shape of Object.keys(baseline[route]) as Shape[]) {
    const key = `${route} ${shape}`;
    const limits = baseline[route][shape];
    const capacity = current.trial(`${key} limit`);
    const [units, minimum] = limits.capacity;
    if (capacity("max_units") < units || capacity("max_wire_B") < minimum) {
      rows.push(
        `| ${key} limit | | | | | | Below ${minimum} B or ${units} units |`,
      );
      flagged++;
    }
    for (const mode of ["clean", "marked", "full"] as const) {
      const name = `${key} ${mode}`;
      const trial = current.trial(name);
      const reference = main?.trial(name);
      const sample = limits[mode === "full" ? "marked" : mode];
      if (
        trial("wire_B") !== sample[0] ||
        (reference && reference("wire_B") !== sample[0])
      )
        throw new Error(`Workload changed: ${name}`);
      const flags: string[] = [];
      const width = shape === "burst" ? 5 : 1;
      if (
        trial("width") !== width ||
        trial("calls") !== width * (mode === "clean" ? 1 : 2)
      )
        flags.push("exchanges");
      if (
        trial("reserved_B") > sample[1] ||
        trial("helper_input_B") > sample[1]
      )
        flags.push("bytes");
      if (mode === "marked" && trial("standalone_saved_B") < limits.saved)
        flags.push("less verification reuse");
      for (const field of ["retries", "refused"]) {
        if (trial(field)) flags.push(`${field}: ${trial(field)}`);
      }
      // Full is a diagnostic control without an archived timing baseline.
      if (mode === "full" && !flags.length) continue;
      const cells = metrics.map((metric, i) => {
        const now = trial(metric);
        const before = reference ? reference(metric) : sample[mac ? 3 : 2][i]!;
        if (!Number.isFinite(now) || !Number.isFinite(before)) {
          if (!mac) flags.push("missing RSS");
          return "n/a";
        }
        if (mode === "full") return String(now);
        const change = (now / before - 1) * 100;
        const cell = `${now} (${change > 0 ? "+" : ""}${change.toFixed(1)}%)`;
        if (
          Math.round(now * 100) * 100 <=
          Math.round(before * 100) * (i === 0 ? 115 : 120)
        )
          return cell;
        flags.push(metric);
        return `**${cell}**`;
      });
      if (flags.length) flagged++;
      if (reference?.("refused"))
        flags.push(`main refused ${reference("refused")}`);
      rows.push(`| ${name} | ${cells.join(" | ")} | ${flags.join(", ")} |`);
    }
  }
}

const referenceHost =
  main?.environment ??
  `${mac ? "Apple M4 Pro" : "AMD EPYC 9V45 96-Core Processor"}, Bun 1.4.5, Betterleaks 2.0.3`;
console.log(`## Outgoing requests: ${flagged} cases to investigate

${revision} vs ${main ? `main at ${main.revision}` : "75ba6c3 (historical, different run)"} on ${platform}/${arch}.
Current: ${current.environment}. Reference: ${referenceHost}.

Bold: median up over 15%, other metrics up over 20%. Compare delivery counts before interpreting speed. See the JSON Lines artifact for capacity, timer lag and full verification controls.

| Case | Median ms | p95 ms | Bun MiB | Helper MiB | Short p95 ms | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
${rows.join("\n")}`);
