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
): string {
  if (!spans.length) return input;
  const repository = trust?.repository;
  const fixtures = repository?.trim()
    ? trust?.verified.get(repository)
    : undefined;
  const parts: string[] = [];
  let offset = 0;
  for (const [start, end] of spans) {
    if (fixtures?.has(bytes.toString("utf8", start, end))) continue;
    parts.push(bytes.toString("utf8", offset, start), "[REDACTED]");
    offset = end;
  }
  if (!offset) return input;
  parts.push(bytes.toString("utf8", offset));
  return parts.join("");
}

export type FieldDecision =
  { kind: "clean" | "redacted"; fields: string[] } | { kind: "failed" };

// Keep standalone detections even when joining changes their context. The
// joined scan also finds literal repeats and matches split across fields.
export function renderFields(
  fields: readonly string[],
  individual: readonly (readonly ByteSpan[])[],
  { bytes, spans: combined }: Findings,
  limit: number,
  trust?: FixtureTrust,
): FieldDecision {
  const output: string[] = [];
  let offset = 0;
  let next = 0;
  let changed = false;
  for (const [i, field] of fields.entries()) {
    const end = offset + Buffer.byteLength(field);
    const ranges = [...individual[i]!];
    while (next < combined.length && combined[next]![0] < end) {
      const [a, b] = combined[next++]!;
      if (a < offset || b > end) return { kind: "failed" };
      ranges.push([a - offset, b - offset]);
    }
    // An exact duplicate is safe. Different overlapping ranges would make
    // the original fixture boundaries ambiguous.
    ranges.sort(([a], [b]) => a - b);
    const unique: ByteSpan[] = [];
    for (const span of ranges) {
      const last = unique.at(-1);
      if (last && last[1] > span[0]) {
        if (last[0] !== span[0] || last[1] !== span[1])
          return { kind: "failed" };
        continue;
      }
      if (--limit < 0) return { kind: "failed" };
      unique.push(span);
    }
    const text = render(
      field,
      { bytes: bytes.subarray(offset, end), spans: unique },
      trust,
    );
    offset = end + 1; // The joined scan separates fields with one LF byte.
    output.push(text);
    changed ||= text !== field;
  }
  if (next !== combined.length) return { kind: "failed" };
  return { kind: changed ? "redacted" : "clean", fields: output };
}
