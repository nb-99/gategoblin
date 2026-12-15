import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the installed hook checks staged additions and redacts its findings", () => {
  const cwd = mkdtempSync(join(tmpdir(), "gategoblin-hook-"));
  const marker =
    "ghp_" +
    createHash("sha256").update("synthetic fixture").digest("hex").slice(0, 36);
  const messageMarker =
    "glpat-" +
    createHash("sha256").update("dummy gitlab").digest("hex").slice(0, 20);
  const file = join(cwd, "partial change.txt");

  // Never inherit the caller's index, hook path, signing or author settings.
  function run(...cmd: string[]) {
    const result = Bun.spawnSync(cmd, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        // The disposable repository has no flake. Use the shell's Lefthook.
        LEFTHOOK_BIN: "lefthook",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    const output = result.stdout.toString() + result.stderr.toString();
    expect(output.includes(marker)).toBe(false);
    expect(output.includes(messageMarker)).toBe(false);
    return { code: result.exitCode, output };
  }

  try {
    for (const name of ["justfile", "lefthook.yml"]) {
      copyFileSync(name, join(cwd, name));
    }
    expect(run("git", "init", "-q").code).toBe(0);
    // Even a text file can have its diff suppressed by Git attributes.
    writeFileSync(join(cwd, ".gitattributes"), "*.txt -diff\n");
    expect(run("git", "add", ".gitattributes").code).toBe(0);
    expect(run("git", "commit", "-m", "initial").code).toBe(0);
    expect(run("lefthook", "install").code).toBe(0);

    writeFileSync(file, `access_token = ${marker}\n`);
    expect(run("git", "add", file).code).toBe(0);
    writeFileSync(file, "benign change\n");
    const blocked = run("git", "hook", "run", "pre-commit");
    expect(blocked.code).not.toBe(0);
    expect(blocked.output).toContain("github-pat");
    expect(readFileSync(file, "utf8")).toBe("benign change\n");

    expect(run("git", "add", file).code).toBe(0);
    writeFileSync(file, `access_token = ${marker}\n`);
    expect(run("git", "hook", "run", "pre-commit").code).toBe(0);
    expect(readFileSync(file, "utf8").includes(marker)).toBe(true);

    // Reproduce a marker committed and then deleted before the branch reaches CI.
    expect(run("git", "add", file).code).toBe(0);
    expect(run("git", "commit", "--no-verify", "-m", "fixture").code).toBe(0);
    writeFileSync(file, "removed\n");
    expect(
      run("git", "commit", "-aqm", `access_token = ${messageMarker}`).code,
    ).toBe(0);
    const history = run("just", "scan");
    expect(history.code).not.toBe(0);
    expect(history.output).toContain("github-pat");
    expect(history.output).toContain("gitlab-pat");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
