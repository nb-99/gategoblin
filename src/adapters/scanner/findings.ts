export type ByteSpan = readonly [number, number];
export type Findings = { bytes: Buffer; spans: readonly ByteSpan[] };

// Both the identity and the independently verified examples come from the
// deployment. Resolve at delivery so revocation also covers pending scans.
export type FixtureTrust = {
  readonly repository: string | undefined;
  verified: ReadonlyMap<string, ReadonlySet<string>>;
};

export function render(
  input: string,
  { bytes, spans }: Findings,
  trust?: FixtureTrust,
  untrusted?: Set<string>,
): string {
  if (!spans.length) return input;
  const repository = trust?.repository;
  const fixtures = repository?.trim()
    ? trust?.verified.get(repository)
    : undefined;
  const parts: string[] = [];
  let offset = 0;
  for (const [start, end] of spans) {
    if (fixtures || untrusted) {
      const match = bytes.toString("utf8", start, end);
      if (fixtures?.has(match)) continue;
      untrusted?.add(match);
    }
    parts.push(bytes.toString("utf8", offset, start), "[REDACTED]");
    offset = end;
  }
  if (!offset) return input;
  parts.push(bytes.toString("utf8", offset));
  return parts.join("");
}

export type FieldDecision =
  | {
      kind: "clean" | "redacted";
      fields: string[];
      excludesFindings?: (wire: string) => boolean;
    }
  | { kind: "failed" };

// Only the joined scan can cover literal repeats in other fields. If it
// loses a standalone finding, we cannot rely on that repeat coverage.
export function renderFields(
  fields: readonly string[],
  individual: readonly (readonly ByteSpan[])[],
  { bytes, spans: combined }: Findings,
  trust?: FixtureTrust,
  verifyWire = false,
): FieldDecision {
  const untrusted = verifyWire ? new Set<string>() : undefined;
  const output: string[] = [];
  let offset = 0;
  let next = 0;
  let changed = false;
  for (const [i, field] of fields.entries()) {
    const end = offset + Buffer.byteLength(field);
    const standalone = individual[i]!;
    let matched = 0;
    const ranges: ByteSpan[] = [];
    while (next < combined.length && combined[next]![0] < end) {
      const [a, b] = combined[next++]!;
      if (a < offset || b > end) return { kind: "failed" };
      const range: ByteSpan = [a - offset, b - offset];
      const expected = standalone[matched];
      if (expected && range[0] === expected[0] && range[1] === expected[1])
        matched++;
      ranges.push(range);
    }
    if (matched !== standalone.length) return { kind: "failed" };
    const text = render(
      field,
      { bytes: bytes.subarray(offset, end), spans: ranges },
      trust,
      untrusted,
    );
    offset = end + 1; // The joined scan separates fields with one LF byte.
    output.push(text);
    changed ||= text !== field;
  }
  if (next !== combined.length) return { kind: "failed" };
  if (!changed) return { kind: "clean", fields: output };
  if (!untrusted) return { kind: "redacted", fields: output };
  return {
    kind: "redacted",
    fields: output,
    excludesFindings: wireGuard(untrusted),
  };
}

function wireGuard(matches: ReadonlySet<string>) {
  return (wire: string) => {
    // Bound aggregate search work even for thousands of distinct hits.
    if (wire.length * matches.size > 32 * 1024 * 1024) return false;
    for (const match of matches) if (wire.includes(match)) return false;
    return true;
  };
}
