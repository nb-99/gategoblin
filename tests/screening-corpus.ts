import { createHash } from "node:crypto";
import * as fc from "fast-check";

type ScreeningCase = {
  id: string;
  surface:
    | "prompt"
    | "attachment"
    | "tool-arguments"
    | "tool-result"
    | "tool-error"
    | "model-request";
  chunks: readonly string[];
} & (
  | { expected: "preserve" }
  | { expected: "withhold" }
  | { expected: "redact"; output: string }
);

// The key-shaped block contains only digests, not encoded key material.
const digest = (name: string) =>
  createHash("sha256").update(`corpus:${name}`).digest("hex");
const github = "ghp_" + digest("github").slice(0, 36);
const gitlab = "glpat-" + digest("gitlab").slice(0, 20);
const multiline = [
  "-----BEGIN " + "PRIVATE KEY-----",
  digest("first"),
  digest("second"),
  "-----END " + "PRIVATE KEY-----",
].join("\n");
export const syntheticMarkers = [github, gitlab, multiline] as const;

async function failureReport(value: string): Promise<string> {
  try {
    await fc.assert(
      fc.property(fc.tuple(fc.nat(1000), fc.constant(value)), ([n]) => n < 10),
      { seed: 42 },
    );
  } catch (error) {
    // Capture the real v5 report without letting a counterexample reach the test runner.
    if (error instanceof Error && /^Shrunk [1-9]\d* time/m.test(error.message))
      return error.message;
  }
  throw new Error("Expected a minimized counterexample");
}

// Normalize scanner replacements to [REDACTED] before comparing outputs.
export const screeningCases: readonly ScreeningCase[] = [
  {
    id: "prompt-placeholder",
    surface: "prompt",
    chunks: ["Explain `Authorization: Bearer ${TOKEN}` without expanding it."],
    expected: "preserve",
  },
  {
    id: "prompt-mixed",
    surface: "prompt",
    chunks: [`Compare ghp_example, ${github} and ${gitlab}.`],
    expected: "redact",
    output: "Compare ghp_example, [REDACTED] and [REDACTED].",
  },
  {
    id: "attachment-checksum",
    surface: "attachment",
    chunks: [`sha256: ${digest("artifact")}\r\nname: café.tar\r\n`],
    expected: "preserve",
  },
  {
    id: "attachment-multiline",
    surface: "attachment",
    chunks: [`profile: demo\n${multiline}\nregion: eu\n`],
    expected: "redact",
    output: "profile: demo\n[REDACTED]\nregion: eu\n",
  },
  {
    id: "tool-benign-id",
    surface: "tool-arguments",
    chunks: ['{"recordId":"glpat-example","dryRun":true}'],
    expected: "preserve",
  },
  {
    id: "tool-flagged-id",
    surface: "tool-arguments",
    chunks: [`{"recordId":"${gitlab}","dryRun":true}`],
    expected: "withhold",
  },
  {
    id: "tool-write",
    surface: "tool-arguments",
    chunks: [`{"path":"example.txt","content":"token = ${github}"}`],
    expected: "withhold",
  },
  {
    id: "result-fragmented",
    surface: "tool-result",
    chunks: [
      `start: ${github.slice(0, 2)}`,
      github.slice(2, 19),
      `${github.slice(19)}; done\n`,
    ],
    expected: "redact",
    output: "start: [REDACTED]; done\n",
  },
  {
    id: "result-fragmented-lookalike",
    surface: "tool-result",
    chunks: ["start: gh", "p_", "example; done\n"],
    expected: "preserve",
  },
  {
    id: "result-fast-check",
    surface: "tool-result",
    chunks: [await failureReport(github)],
    expected: "redact",
    output: await failureReport("[REDACTED]"),
  },
  {
    id: "error-repeated",
    surface: "tool-error",
    chunks: [`401: Bearer ${gitlab}\r\nretry: Bearer ${gitlab}\r\n`],
    expected: "redact",
    output: "401: Bearer [REDACTED]\r\nretry: Bearer [REDACTED]\r\n",
  },
  {
    id: "request-reused-reply",
    surface: "model-request",
    chunks: [`{"role":"assistant","content":"Test fixture: ${github}"}`],
    expected: "redact",
    output: '{"role":"assistant","content":"Test fixture: [REDACTED]"}',
  },
];

// Only compare the final delivery. A scanner error is not a successful withholding decision.
type Delivery =
  | { kind: "delivered"; text: string }
  | { kind: "withheld" }
  | { kind: "error" };

export function matchesExpected(
  sample: ScreeningCase,
  actual: Delivery,
): boolean {
  if (sample.expected === "withhold") return actual.kind === "withheld";
  if (actual.kind !== "delivered") return false;
  return (
    actual.text ===
    (sample.expected === "preserve" ? sample.chunks.join("") : sample.output)
  );
}
