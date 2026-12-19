type Use = "content" | "action";

// A default grep with five distinct matches on each of 100 lines can
// require over 700 fields including paths, lines and metadata.
export const MAX_FIELDS = 1024;
// A model request includes many prior tool calls and their decoded arguments.
// Keep them together so one contextual match can cover the entire history.
export const MAX_REQUEST_FIELDS = 4096;

export type ScreeningDecision =
  | { kind: "clean"; text: string }
  | { kind: "redacted"; text: string }
  | { kind: "withheld" }
  | { kind: "failed" };

// Even a change outside a credential field can redirect a tool action.
export function decideAction(
  input: string,
  changed: boolean,
): ScreeningDecision {
  return changed ? { kind: "withheld" } : { kind: "clean", text: input };
}

export function decide(
  use: Use,
  input: string,
  output: string,
): ScreeningDecision {
  if (use === "action") return decideAction(input, output !== input);
  if (output === input) return { kind: "clean", text: input };
  return { kind: "redacted", text: output };
}

// Await in a separate frame so Bun can collect the chunks while a scan waits.
async function finish(
  use: Use,
  input: string,
  pending: Promise<string>,
): Promise<ScreeningDecision> {
  try {
    return decide(use, input, await pending);
  } catch {
    // Scanner errors can repeat the input.
    return { kind: "failed" };
  }
}

// Supply all chunks of one delivery. The adapter must validate the reply
// for this exact input or reject the scan.
export function screen(
  use: Use,
  chunks: readonly string[],
  scan: (input: string) => Promise<string>,
): Promise<ScreeningDecision> {
  try {
    const input = chunks.join("");
    return finish(use, input, scan(input));
  } catch {
    return Promise.resolve({ kind: "failed" });
  }
}
