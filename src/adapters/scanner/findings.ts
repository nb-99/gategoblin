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

type FieldView = {
  fields: readonly string[];
  individual: readonly (readonly ByteSpan[])[];
  combined: Findings;
};

// Only the joined scan can cover literal repeats in other fields. If it
// loses a standalone finding, we cannot rely on that repeat coverage.
export function renderFields(
  { fields, individual, combined: { bytes, spans: combined } }: FieldView,
  trust?: FixtureTrust,
  verifyWire = false,
  additions?: boolean[],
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
    additions?.push(ranges.length > matched);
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

// Keep each alternate in its submitted slot. A shared field can acquire a
// contextual finding from either view, even if it scanned clean on its own.
export function renderFieldViews(
  raw: FieldView,
  plain: FieldView,
  positions: readonly number[],
  trust?: FixtureTrust,
): FieldDecision {
  const rawAdded: boolean[] = [];
  const plainAdded: boolean[] = [];
  const original = renderFields(raw, trust, false, rawAdded);
  const alternate = renderFields(plain, trust, false, plainAdded);
  if (original.kind === "failed" || alternate.kind === "failed")
    return { kind: "failed" };
  const fields = original.fields;
  let next = 0;
  for (const [i, text] of alternate.fields.entries()) {
    if (positions[next] === i) {
      fields.push(text);
      next++;
    } else if (text !== raw.fields[i] && text !== fields[i]) {
      // Both joins reproduced every standalone range. If only one added
      // findings, that edit covers both views of this identical field.
      if (!rawAdded[i] || fields[i] === raw.fields[i]) fields[i] = text;
      else if (plainAdded[i]) fields[i] = "[REDACTED]";
    }
  }
  return {
    kind: alternate.kind === "redacted" ? "redacted" : original.kind,
    fields,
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
