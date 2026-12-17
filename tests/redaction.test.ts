import { test } from "bun:test";
import { createHash } from "node:crypto";
import * as fc from "fast-check";

test("Betterleaks redacts synthetic counterexamples and preserves replay details", async () => {
  const report = fc.record({
    seed: fc.integer(),
    path: fc.array(fc.nat(100), { minLength: 1, maxLength: 12 }),
    newline: fc.constantFrom("\n", "\r\n"),
    copies: fc.integer({ min: 1, max: 4 }),
  });

  await fc.assert(
    fc.property(report, ({ seed, path, newline, copies }) => {
      // Keep the marker out of fast-check's own failure report.
      const digest = createHash("sha256")
        .update(`fixture:${seed}`)
        .digest("hex");
      const marker = "ghp_" + digest.slice(0, 36);
      const input = [
        "Property failed: preserves parsed fields",
        `Seed: ${seed}`,
        `Shrink path: ${path.join(":")}`,
        ...Array<string>(copies).fill(
          `Counterexample: access_token = ${marker}`,
        ),
        "End of report",
      ].join(newline);
      const result = Bun.spawnSync(["betterleaks", "redact", "--whole", "-"], {
        stdin: Buffer.from(input),
        env: { PATH: process.env.PATH },
      });
      if (result.exitCode !== 0) throw new Error("Betterleaks failed to run");
      return (
        result.stdout.toString() === input.replaceAll(marker, "[REDACTED]")
      );
    }),
    { numRuns: 25 },
  );
});
