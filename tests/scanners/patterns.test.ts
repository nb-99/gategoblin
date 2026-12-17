import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detector, engines, invoke, report } from "./cli.ts";
import { patterns } from "./patterns.ts";

for (const engine of engines) {
  test(`${engine}: additional markers trigger the intended rules`, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "patterns-"));
    const cwd = root.path;
    const input = patterns.map(([, marker]) => `token = ${marker}\n`).join("");
    const result = await invoke(
      { cwd, env: { HOME: cwd, TMPDIR: cwd } },
      detector("betterleaks", engine),
      input,
    );
    const found = report("betterleaks", result);
    expect(found.map(({ rule, start }) => [rule, start]).sort()).toEqual(
      patterns.map(([rule], i) => [rule, i + 1]).sort(),
    );
  });
}
