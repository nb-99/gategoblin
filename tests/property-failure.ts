import * as fc from "fast-check";

export async function failureReport(
  value: string,
  replay?: { seed: number; path: string },
): Promise<string> {
  try {
    await fc.assert(
      fc.property(fc.tuple(fc.nat(1000), fc.constant(value)), ([n]) => n < 10),
      replay ? { ...replay, endOnFailure: true } : { seed: 42 },
    );
  } catch (error) {
    // Capture the real v5 report without letting a counterexample reach the test runner.
    if (
      error instanceof Error &&
      (replay ? /^Shrunk 0 time/m : /^Shrunk [1-9]\d* time/m).test(
        error.message,
      )
    )
      return error.message;
  }
  throw new Error("Expected a minimized counterexample");
}
