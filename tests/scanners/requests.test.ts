import { expect, test } from "bun:test";
import { lineKeywords } from "../../src/adapters/opencode/requests.ts";
import { executable, invoke } from "./cli.ts";
import { baseline } from "./request-baseline.ts";
import { measure, sizes, type Shape } from "./requests.ts";

test("extra JSON context follows the pinned scanner's line filters", async () => {
  const { output } = await invoke(
    { cwd: process.cwd(), env: {} },
    [executable("TEST_BETTERLEAKS"), "config", "show", "toml"],
    "",
  );
  const config = Bun.TOML.parse(output) as {
    filter: string;
    rules: { filter?: string; keywords?: string[] }[];
  };
  expect(config.filter).not.toMatch(/line/i);
  const keywords = new Set<string>();
  for (const rule of config.rules) {
    if (!rule.filter || !/line/i.test(rule.filter)) continue;
    if (!rule.keywords?.length) throw new Error("Unconditional line filter");
    for (const keyword of rule.keywords) keywords.add(keyword);
  }
  expect(keywords).toEqual(new Set(lineKeywords));
});

for (const route of ["http", "ws"] as const) {
  for (const shape of Object.keys(sizes) as Shape[]) {
    test(`${route} ${shape} meets outgoing delivery and scanner budgets`, async () => {
      const limits = baseline[route][shape];
      const width = shape === "burst" ? 5 : 1;
      const [capacity, minimum] = limits.capacity;
      const trials = await measure(route, shape, { capacity });
      if (!trials) throw new Error("Missing trials");
      for (const mode of ["clean", "marked"] as const) {
        const [wire, ceiling] = limits[mode];
        const trial = trials[mode];
        expect(trial.wire).toBe(wire);
        expect(trial.calls).toBe(width * (mode === "clean" ? 1 : 2));
        expect(trial.bytes).toBeLessThanOrEqual(ceiling);
        expect(trial.reserved).toBeLessThanOrEqual(ceiling);
      }
      expect(trials.marked.reused).toBeGreaterThanOrEqual(limits.saved);
      expect(trials.largest.wire).toBeGreaterThanOrEqual(minimum);
    });
  }
}
