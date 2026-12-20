import { expect, test } from "bun:test";
import { decide } from "../src/protection/screen.ts";

test("even a Unicode normalization change withholds an action", () => {
  const target = "write to café";
  expect(decide("action", target, target)).toEqual({
    kind: "clean",
    text: target,
  });
  expect(decide("action", target, target.normalize("NFD"))).toEqual({
    kind: "withheld",
  });
});
