import { Plugin } from "@opencode/plugin";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("Bun resolves the OpenCode server SDK", () => {
  expect(Plugin.define).toBeFunction();
});

test("core modules stay independent of adapters, runtime I/O and each other", () => {
  const cwd = mkdtempSync(join(tmpdir(), "gategoblin-graph-"));
  const check = (recipe: string) => Bun.spawnSync(["just", recipe], { cwd });
  const fixture = (path: string, source: string) =>
    writeFileSync(join(cwd, path), source);
  try {
    for (const file of [
      ".dependency-cruiser.mjs",
      "eslint.config.mjs",
      "tsconfig.json",
      "justfile",
      "package.json",
    ]) {
      copyFileSync(file, join(cwd, file));
    }
    symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "dir");
    for (const dir of [
      "src/adapters/opencode",
      "src/protection",
      "src/review",
      "tests",
    ]) {
      mkdirSync(join(cwd, dir), { recursive: true });
    }
    const sdk = 'export { Plugin } from "@opencode/plugin";';
    const read =
      'export const read = () => globalThis.Bun.file("input.txt").text();';
    const runtime = `${read}
      export const log = () => globalThis.console.log("ready");
      export const env = () => import.meta.env;
      export const load = () => { import.meta.require("node:fs"); };`;
    fixture("src/adapters/opencode/host.ts", `${sdk}\n${runtime}`);
    fixture("src/review/judge.ts", 'export type Verdict = "ask";');
    fixture(
      "src/shared.ts",
      'export type { Verdict } from "./review/judge.ts"; export { readFile } from "node:fs/promises";',
    );
    expect(check("architecture").exitCode).toBe(0);

    fixture(
      "src/protection/screen.ts",
      `${sdk}\nexport type { Verdict } from "../shared.ts";\nimport "../adapters/opencode/host.ts";`,
    );
    fixture(
      "src/protection/output.ts",
      'export { stdout } from "node:process";',
    );
    fixture("src/review/input.ts", 'export { stdin } from "process";');
    fixture("src/review/db.ts", 'import "node:sqlite";');
    fixture("src/protection/cli.ts", 'import "readline/promises";');
    fixture("src/protection/read.ts", runtime);
    fixture(
      "src/shared-protection.ts",
      'export type { Screening } from "./protection/types.ts";',
    );
    fixture("src/protection/types.ts", 'export type Screening = "clean";');
    fixture(
      "src/review/reverse.ts",
      'export type { Screening } from "../shared-protection.ts";\nimport "../adapters/opencode/host.ts";',
    );
    fixture("src/review/runtime.ts", runtime);
    fixture("src/first.ts", 'import "./second.ts";');
    fixture("src/second.ts", 'import "./first.ts";');
    fixture("tests/helper.ts", 'export const value = "test";');
    fixture("src/main.ts", 'import "../tests/helper.ts";');
    const result = check("architecture");
    const report = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode).not.toBe(0);
    expect(report).toContain("opencode-sdk-only-in-adapter");
    expect(report).toContain("protection-independent-of-review");
    expect(report).toContain(
      "review-independent-of-protection: src/review/reverse.ts",
    );
    expect(report).toContain("no-cycles");
    expect(report).toContain("production-independent-of-tests");
    for (const file of [
      "protection/screen.ts",
      "protection/output.ts",
      "review/input.ts",
      "review/db.ts",
      "protection/cli.ts",
    ]) {
      expect(report).toContain(`core-independent-of-io: src/${file}`);
    }
    expect(report).toContain(
      "core-independent-of-adapters: src/protection/screen.ts",
    );
    expect(report).toContain(
      "core-independent-of-adapters: src/review/reverse.ts",
    );

    const lint = check("lint");
    const diagnostics = lint.stdout.toString() + lint.stderr.toString();
    expect(lint.exitCode).toBe(1);
    expect(diagnostics).toContain("src/protection/read.ts");
    expect(diagnostics).toContain("src/review/runtime.ts");
    expect(diagnostics).toContain("Unexpected use of 'Bun'");
    expect(diagnostics).toContain("Unexpected use of 'console'");
    expect(diagnostics.match(/no-restricted-syntax/g)).toHaveLength(4);
    expect(diagnostics).not.toContain("src/adapters/opencode/host.ts");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
