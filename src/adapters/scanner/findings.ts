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
      proof?: object;
      excludesFindings?: (wire: string) => boolean;
      checkRepeats?: (
        body: string,
        plain: string,
      ) => "keep" | "plain" | "withhold";
    }
  | { kind: "failed" };

type FieldView = { fields: readonly string[] } & (
  | {
      individual: readonly (readonly ByteSpan[])[];
      combined: Findings;
      clear?: never;
    }
  // Only a verified model batch may omit the client-side standalone ranges.
  | {
      individual?: never;
      combined: Findings & { batch: "verified" };
      clear?: Set<string>;
    }
);

type ViewHits = { added: boolean[]; matches: Set<string> };

// Only the joined scan can cover literal repeats in other fields. If it
// loses a standalone finding, we cannot rely on that repeat coverage.
export function renderFields(
  {
    fields,
    individual,
    clear,
    combined: { bytes, spans: combined },
  }: FieldView,
  trust?: FixtureTrust,
  verifyWire = false,
  view?: ViewHits,
): FieldDecision {
  const untrusted = verifyWire ? new Set<string>() : undefined;
  const output: string[] = [];
  let offset = 0;
  let next = 0;
  let changed = false;
  for (const [i, field] of fields.entries()) {
    const end = offset + Buffer.byteLength(field);
    const standalone = individual?.[i] ?? [];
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
    // Before applying fixture trust: a trusted hit is not an empty scan.
    if (!ranges.length) clear?.add(field);
    view?.added.push(ranges.length > matched);
    const text = render(
      field,
      { bytes: bytes.subarray(offset, end), spans: ranges },
      trust,
      untrusted ?? view?.matches,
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
  const rawHits: ViewHits = { added: [], matches: new Set() };
  const plainHits: ViewHits = { added: [], matches: new Set() };
  const original = renderFields(raw, trust, false, rawHits);
  const alternate = renderFields(plain, trust, false, plainHits);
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
      if (!rawHits.added[i] || fields[i] === raw.fields[i]) fields[i] = text;
      else if (plainHits.added[i]) fields[i] = "[REDACTED]";
    }
  }
  if (original.kind === "clean" && alternate.kind === "clean") return original;
  // Betterleaks already covers repeats within each join. Check only literals
  // missing from the other join, after the adapter selects the final body.
  for (const match of rawHits.matches)
    if (plainHits.matches.delete(match)) rawHits.matches.delete(match);
  // One prompt-wide budget, enough for 32 searches of a 4 MiB styled log.
  let remaining = 128 * 1024 * 1024;
  function excludes(text: string, matches: ReadonlySet<string>) {
    // If a full search cannot fit, rule out literals with an absent pair
    // before spending later files' budget. Low-byte collisions only cause
    // extra exact searches, never a missed match.
    let candidates: Iterable<string> = matches;
    if (text.length * matches.size > remaining) {
      const pair = (s: string, i: number) =>
        ((s.charCodeAt(i - 1) & 255) << 8) | (s.charCodeAt(i) & 255);
      const present = new Uint8Array(65_536);
      for (let i = 1; i < text.length; i++) present[pair(text, i)] = 1;
      const possible = [...matches].filter((match) => {
        if (match.length > text.length) return false;
        for (let i = 1; i < match.length; i++)
          if (!present[pair(match, i)]) return false;
        return true;
      });
      if (text.length * possible.length > remaining) return false;
      candidates = possible;
    }
    for (const match of candidates) {
      if (match.length > text.length) continue;
      remaining -= text.length;
      if (text.includes(match)) return false;
    }
    return true;
  }
  return {
    kind: "redacted",
    fields,
    checkRepeats(body, plain) {
      if (!excludes(plain, rawHits.matches)) return "withhold";
      if (body !== plain && !excludes(body, plainHits.matches)) return "plain";
      return "keep";
    },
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
