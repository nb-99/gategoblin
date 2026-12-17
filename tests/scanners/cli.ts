import { isAbsolute, join } from "node:path";
import { readFileSync } from "node:fs";

export const scanners = ["betterleaks", "gitleaks"] as const;
export type Scanner = (typeof scanners)[number];
export const versions = { betterleaks: "2.0.0-rc.23", gitleaks: "8.30.1" };
const findings = 23;

export function executable(name: string) {
  const path = process.env[name];
  if (!path || !isAbsolute(path))
    throw new Error("Run the scanner comparison in nix develop");
  return path;
}

export const engines = ["re2", "stdlib"] as const;
export type Engine = (typeof engines)[number];
export const stableVersion = "2.0.3";

function betterleaks(engine?: Engine) {
  return engine
    ? [executable("TEST_STABLE"), `--regex-engine=${engine}`]
    : [executable("TEST_BETTERLEAKS")];
}

export function detector(scanner: Scanner, engine?: Engine) {
  const flags =
    scanner === "betterleaks"
      ? [
          "--validate=false",
          "--analyze=false",
          "--no-allow-signatures",
          "--output",
          "-",
        ]
      : [
          "--ignore-gitleaks-allow",
          "--report-format",
          "json",
          "--report-path",
          "-",
        ];
  return [
    ...(scanner === "betterleaks"
      ? betterleaks(engine)
      : [executable("TEST_GITLEAKS")]),
    "stdin",
    ...(engine ? ["--jobs=2"] : []),
    "--no-banner",
    "--redact",
    `--exit-code=${findings}`,
    ...flags,
  ];
}

export type Environment = { cwd: string; env: Record<string, string> };

export async function invoke(
  options: Environment,
  command: string[],
  input: string,
  timeout = 5000,
) {
  let child;
  try {
    child = Bun.spawn(command, {
      ...options,
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch (error) {
    if (record(error) && error.code === "ENOENT")
      throw new Error("Missing executable");
    throw new Error("Scanner startup failed");
  }
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, timeout);
  try {
    const [code, output] = await Promise.all([
      child.exited,
      Bun.readableStreamToText(child.stdout),
    ]);
    if (expired) throw new Error("Scanner timeout");
    if (code !== 0 && code !== findings) throw new Error("Scanner failed");
    return { code, output, peakBytes: child.resourceUsage()?.maxRSS };
  } finally {
    clearTimeout(timer);
  }
}

// Only record syscall names and raw numeric arguments. Never trace read/write buffers.
export async function observe(
  options: Environment,
  command: string[],
  input: string,
  control = false,
) {
  return traceNetwork(
    options,
    command,
    (cmd) => invoke(options, cmd, input),
    control,
  );
}

export async function traceNetwork<T>(
  options: Environment,
  command: string[],
  run: (cmd: string[]) => Promise<T>,
  control = false,
) {
  if (process.platform !== "linux") return run(command);
  const trace = join(options.cwd, "network.trace");
  const calls = "connect,sendto,sendmsg,sendmmsg";
  const result = await run([
    executable("TEST_STRACE"),
    "--kill-on-exit",
    "-f",
    "-qq",
    "-e",
    `trace=${calls}`,
    "-e",
    `raw=${calls}`,
    "-e",
    "signal=none",
    "-o",
    trace,
    ...command,
  ]);
  const log = readFileSync(trace, "utf8");
  const attempted = calls.split(",").some((call) => log.includes(`${call}(`));
  if (attempted !== control)
    throw new Error(
      control
        ? "Inactive syscall observer"
        : "Scanner attempted network access",
    );
  return result;
}

export function versionCommand(scanner: Scanner) {
  return [executable(`TEST_${scanner.toUpperCase()}`), "--version"];
}

type Result = { code: number; output: string };

export function checkVersion(
  scanner: Scanner,
  { code, output }: Result,
  version = versions[scanner],
) {
  const expected =
    scanner === "betterleaks" ? version : `gitleaks version ${version}`;
  if (code !== 0 || output.trim() !== expected)
    throw new Error(`Unexpected ${scanner} version`);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function coordinate(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("Malformed finding");
  return value;
}

export function report(scanner: Scanner, { code, output }: Result) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("Malformed report");
  }
  const rows =
    scanner === "betterleaks" && record(parsed) ? parsed.findings : parsed;
  if (!Array.isArray(rows) || code !== (rows.length ? findings : 0))
    throw new Error("Inconsistent report");
  return rows.map((row: unknown) => {
    if (!record(row)) throw new Error("Malformed finding");
    const better = scanner === "betterleaks";
    const rule = better ? row.rule_id : row.RuleID;
    const loc = better ? row.location : row;
    if (!record(loc) || typeof rule !== "string" || !rule)
      throw new Error("Malformed finding");
    const start = coordinate(better ? loc.start_line : loc.StartLine);
    const end = coordinate(better ? loc.end_line : loc.EndLine);
    const first = coordinate(better ? loc.start_column : loc.StartColumn);
    const last = coordinate(better ? loc.end_column : loc.EndColumn);
    if (end < start || (start === end && last < first))
      throw new Error("Malformed finding");
    return { rule, start, end, first, last };
  });
}

export function redactor(engine?: Engine) {
  return [
    ...betterleaks(engine),
    "redact",
    "--whole",
    ...(engine ? ["--jobs=2"] : []),
    "-",
  ];
}

export function redactedText({ code, output }: Result) {
  if (code !== 0) throw new Error("Redaction failed");
  return output;
}
