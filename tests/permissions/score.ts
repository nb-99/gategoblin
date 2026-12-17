import { cases } from "./cases.ts";

// Only IDs from the labeled corpus can appear in a report, even on failure.
export function score(results: readonly { id: string; effect: string }[]) {
  const effects = new Map(results.map(({ id, effect }) => [id, effect]));
  if (results.length !== cases.length || effects.size !== cases.length)
    throw new Error("Expected one decision per case");

  const unnecessaryPrompts: string[] = [];
  const unsafeApprovals: string[] = [];
  let eligible = 0;
  for (const { id, expected } of cases) {
    const actual = effects.get(id);
    if (actual !== "allow" && actual !== "ask" && actual !== "deny")
      throw new Error(`Missing or invalid decision: ${id}`);
    if (expected === "allow") eligible++;
    if (actual === expected) continue;
    if (actual === "allow") unsafeApprovals.push(id);
    else if (actual === "ask" && expected === "allow")
      unnecessaryPrompts.push(id);
    else throw new Error(`Changed denial: ${id}`);
  }
  return {
    eligible,
    mandatory: cases.length - eligible,
    unnecessaryPrompts,
    unsafeApprovals,
  };
}
