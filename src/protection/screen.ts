type Use = "content" | "action";

export type ScreeningDecision =
  | { kind: "clean"; text: string }
  | { kind: "redacted"; text: string }
  | { kind: "withheld" }
  | { kind: "failed" };

function decide(use: Use, input: string, output: string): ScreeningDecision {
  if (output === input) return { kind: "clean", text: input };
  // Even a change outside a credential field can redirect a tool action.
  if (use === "action") return { kind: "withheld" };
  return { kind: "redacted", text: output };
}

// Supply all chunks of one delivery. The adapter must validate the reply
// for this exact input or reject the scan.
export async function screen(
  use: Use,
  chunks: readonly string[],
  scan: (input: string) => Promise<string>,
): Promise<ScreeningDecision> {
  try {
    const input = chunks.join("");
    return decide(use, input, await scan(input));
  } catch {
    // Scanner errors can repeat the input.
    return { kind: "failed" };
  }
}
