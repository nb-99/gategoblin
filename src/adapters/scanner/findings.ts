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
