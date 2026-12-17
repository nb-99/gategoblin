import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "../screening-corpus.ts";
import {
  checkVersion,
  detector,
  engines,
  executable,
  invoke,
  observe,
  redactedText,
  redactor,
  report,
  traceNetwork,
  versionCommand,
  versions,
  type Engine,
  type Environment,
} from "./cli.ts";
import { coverage, withObservers } from "./compare.ts";
import { patterns } from "./patterns.ts";
import { startWorker } from "./worker.ts";

async function expectFailure(
  options: Environment,
  command: string[],
  input: string,
) {
  await traceNetwork(options, command, async (cmd) => {
    const failed = await invoke(options, cmd, input).then(
      () => false,
      (error: unknown) =>
        error instanceof Error && error.message === "Scanner failed",
    );
    if (!failed) throw new Error("Expected scanner failure");
  });
}

async function checkCli(options: Environment, engine: Engine) {
  for (const cmd of [detector("betterleaks", engine), redactor(engine)]) {
    const invalid = cmd.map((arg) => (arg === "--jobs=2" ? "--jobs=-1" : arg));
    await expectFailure(options, invalid, syntheticMarkers[0]);
  }
  let markers = 0;
  for (const sample of screeningCases) {
    const input = sample.chunks.join("");
    const findings = report(
      "betterleaks",
      await observe(options, detector("betterleaks", engine), input),
    );
    const counts = coverage(input, findings);
    if (counts.missed || counts.extra || counts.shifted)
      throw new Error(`Detection mismatch: ${sample.id}`);
    markers += counts.markers;
    const text = redactedText(await observe(options, redactor(engine), input));
    checkDelivery(sample, text);
  }
  return markers;
}

function checkDelivery(sample: (typeof screeningCases)[number], text: string) {
  const changed = sample.chunks.join("") !== text;
  const correct =
    sample.surface === "tool-arguments" && changed
      ? matchesExpected(sample, { kind: "withheld" })
      : matchesExpected(sample, { kind: "delivered", text });
  if (!correct) throw new Error(`Unexpected delivery: ${sample.id}`);
}

async function checkHelper(options: Environment, command: string[]) {
  // A truncated header must terminate the worker. Only a fresh process receives new requests.
  await expectFailure(options, command, "bad");
  await traceNetwork(options, command, async (cmd) => {
    const worker = startWorker(options, cmd);
    try {
      for (const sample of [
        ...screeningCases,
        ...screeningCases.toReversed(),
      ]) {
        checkDelivery(sample, await worker.redact(sample.chunks.join("")));
      }
      for (const [rule, marker] of patterns) {
        const input = `token = ${marker}\n`;
        if ((await worker.redact(input)) !== "token = [REDACTED]\n")
          throw new Error(`Incorrect helper redaction: ${rule}`);
      }
      for (const input of [
        "",
        "line one\r\nline two\0",
        "end without newline",
      ]) {
        if ((await worker.redact(input)) !== input)
          throw new Error("Worker framing mismatch");
      }
    } finally {
      await worker.close();
    }
  });
}

// Run the real candidates from a caller whose configuration suppresses findings.
export async function checkIntegrations() {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "stable-config-"));
  const cwd = workspace.path;
  const config = join(cwd, ".betterleaks.toml");
  writeFileSync(
    config,
    `[[rules]]
id = "fixture"
description = "Unrelated fixture"
regex = '''fixture_string_that_does_not_match'''
`,
  );
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    BETTERLEAKS_CONFIG: config,
    TEST_BETTERLEAKS: executable("TEST_BETTERLEAKS"),
    TEST_HELPER: executable("TEST_HELPER"),
    TEST_STRACE: process.env.TEST_STRACE ?? "",
  };
  for (const engine of engines) {
    const control = await invoke(
      { cwd, env },
      detector("betterleaks", engine),
      syntheticMarkers[0],
    );
    if (report("betterleaks", control).length)
      throw new Error("Inactive configuration control");
  }
  const check = Bun.spawn(
    [process.execPath, "--no-install", join(import.meta.dir, "stable.ts")],
    {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 120000,
      killSignal: "SIGKILL",
    },
  );
  const [code, output] = await Promise.all([
    check.exited,
    Bun.readableStreamToText(check.stdout),
  ]);
  if (code !== 0 || output.trim() !== "verified") {
    const stage = output.trim();
    if (/^(version|observers|network|(cli|helper) (re2|stdlib))$/.test(stage))
      throw new Error(`Integration check failed: ${stage}`);
    throw new Error("Incomplete integration checks");
  }
  console.log(
    `Stable ${versions.betterleaks}: both engines passed ${screeningCases.length} cases, 10 detections each. Lazy and precompiled helpers passed replay, fresh startup and ${patterns.length} additional patterns. 0 proxy connections; network calls ${process.platform === "linux" ? "0 observed" : "unverified"}`,
  );
}

if (import.meta.main) {
  let stage = "observers";
  try {
    await withObservers(async (options) => {
      stage = "version";
      checkVersion(
        "betterleaks",
        await observe(options, versionCommand("betterleaks"), ""),
      );
      for (const engine of engines) {
        stage = `cli ${engine}`;
        if ((await checkCli(options, engine)) !== 10)
          throw new Error("Unexpected corpus size");
        stage = `helper ${engine}`;
        const helper = [executable("TEST_HELPER"), engine];
        await checkHelper(options, helper);
        await checkHelper(options, [...helper, "precompile"]);
      }
      stage = "observers";
    });
    console.log("verified");
  } catch (error) {
    const network =
      error instanceof Error &&
      (error.message === "Scanner attempted network access" ||
        error.message === "Scanner contacted proxy");
    console.log(network ? "network" : stage);
    process.exitCode = 1;
  }
}
