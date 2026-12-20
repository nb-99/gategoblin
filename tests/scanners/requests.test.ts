import { expect, test } from "bun:test";
import { baseline } from "./request-baseline.ts";
import { measure, sizes, type Shape } from "./requests.ts";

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
