import { expect, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { screeningCases, syntheticMarkers } from "../screening-corpus.ts";
import { detector, invoke, report, scanners } from "./cli.ts";
import { compare, coverage } from "./compare.ts";

test("compare detections and final deliveries by case class", async () => {
  const rows = await compare();
  console.log(
    `Scanner comparison ${process.platform}/${process.arch}: 0 proxy connections; network syscalls: ${process.platform === "linux" ? "0 observed" : "unverified"}`,
  );
  for (const scanner of scanners) {
    const results = rows.filter((row) => row.scanner === scanner);
    expect(results).toHaveLength(screeningCases.length);
    for (const expected of ["preserve", "redact", "withhold"]) {
      const group = results.filter((row) => row.expected === expected);
      const total = (key: "markers" | "missed" | "extra" | "shifted") =>
        group.reduce((n, r) => n + r[key], 0);
      const count = (outcome: string) =>
        group.filter((row) => row.outcome === outcome).length;
      console.log(
        `${scanner} ${expected}: missed ${total("missed")}/${total("markers")}, false positives ${total("extra")}, shifted ${total("shifted")}, exact ${count("exact")}/${group.length}, unsupported ${count("unsupported")}`,
      );
    }
    expect(
      results.filter((r) => r.missed || r.extra || r.outcome === "mismatch"),
    ).toEqual([]);
    expect(
      results.filter((r) => r.outcome === "unsupported").map((r) => r.id),
    ).toEqual(
      scanner === "betterleaks"
        ? []
        : screeningCases
            .filter((c) => c.expected === "redact")
            .map((c) => c.id),
    );
    expect(results.filter((r) => r.shifted).map((r) => r.id)).toEqual(
      scanner === "betterleaks"
        ? []
        : ["attachment-multiline", "result-fast-check", "error-repeated"],
    );
  }

  // Show the alternate rules really suppress a detection before replaying
  // the full comparison from a workspace that supplies them.
  using workspace = mkdtempDisposableSync(join(tmpdir(), "scanner-workspace-"));
  const cwd = workspace.path;
  const config = join(cwd, ".gitleaks.toml");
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
    GITLEAKS_CONFIG: config,
  };
  const mixed = screeningCases.find((c) => c.id === "prompt-mixed");
  if (!mixed) throw new Error("Missing mixed control");
  for (const scanner of scanners) {
    const control = await invoke(
      { cwd, env },
      detector(scanner),
      mixed.chunks.join(""),
    );
    expect(report(scanner, control)).toHaveLength(0);
  }
  const replay = await invoke(
    {
      cwd,
      env: {
        ...env,
        TEST_BETTERLEAKS: process.env.TEST_BETTERLEAKS ?? "",
        TEST_GITLEAKS: process.env.TEST_GITLEAKS ?? "",
        TEST_STRACE: process.env.TEST_STRACE ?? "",
      },
    },
    [process.execPath, "--no-install", join(import.meta.dir, "compare.ts")],
    "",
    30000,
  );
  expect(replay.output.trim() === JSON.stringify(rows)).toBe(true);
}, 65000);

test("one finding cannot cover two identical occurrences", () => {
  const marker = syntheticMarkers[0];
  const finding = {
    rule: "github-pat",
    start: 1,
    end: 1,
    first: 1,
    last: marker.length,
  };
  expect(coverage(`${marker}\n${marker}`, [finding, finding])).toEqual({
    markers: 2,
    missed: 1,
    extra: 1,
    shifted: 0,
  });
});

test("scanner failures never count as completed findings", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-failures-"));
  const options = {
    cwd: root.path,
    env: { HOME: root.path, TMPDIR: root.path },
  };
  const failure = async (cmd: string[], timeout?: number) => {
    try {
      await invoke(options, cmd, syntheticMarkers[0], timeout);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : undefined;
    }
  };
  expect(await failure([join(root.path, "missing")])).toBe(
    "Missing executable",
  );
  expect(
    await failure([process.execPath, "-e", "await Bun.sleep(30000)"], 100),
  ).toBe("Scanner timeout");
  expect(await failure([process.execPath, "-e", "process.exit(1)"])).toBe(
    "Scanner failed",
  );
  const malformed = await invoke(
    options,
    [process.execPath, "-e", "console.log(await Bun.stdin.text())"],
    syntheticMarkers[0],
  );
  for (const scanner of scanners) {
    expect(() => report(scanner, malformed)).toThrow("Malformed report");
    const output = scanner === "betterleaks" ? '{"findings":[]}' : "[]";
    expect(() => report(scanner, { code: 23, output })).toThrow(
      "Inconsistent report",
    );
  }
});
