import {
  MAX_REQUEST_FIELDS,
  type ScreeningDecision,
} from "./protection/screen.ts";

export const HISTORY_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const HISTORY_MAX_RECORDS = 1_000_000;

const outcomes = [
  "clean",
  "redacted",
  "withheld",
  "failed",
  "cancelled",
  "expired",
  "overloaded",
  "field-limit",
  "unavailable",
  "closed",
] as const;

export type ScanTiming = {
  queueMs: number;
  scanMs: number;
  recoveryMs: number;
  largestBlockerMs: number;
  fieldsScanned: number;
  attempts: 0 | 1 | 2;
  outcome: (typeof outcomes)[number];
};

export type StoredScanTiming = ScanTiming & { recordedAtMs: number };

export const FAILURE_NOTICES = {
  invalidEvent: "Diagnostic event rejected.",
  storageSaturated: "Diagnostic history queue saturated; event dropped.",
  storageFailed: "Diagnostic history unavailable; event dropped.",
  storagePathRejected: "Diagnostic history path rejected; using memory only.",
  debugWithheld: "Debug output withheld.",
} as const;

export type ScanTimingSummary = {
  total: number;
  completed: number;
  incomplete: number;
  neverRan: number;
  fieldCountSamples: number;
  fieldLimitRejections: number;
  totalFieldsScanned: number;
  maxFieldsScanned: number;
  fastCompleted: number;
  fastBlockedBySingle: number;
  fastBlockedBySingleRatio: number | null;
  fastDelayedByMultiple: number;
  fastDelayedByRecovery: number;
};

const KEYS = new Set<PropertyKey>([
  "queueMs",
  "scanMs",
  "recoveryMs",
  "largestBlockerMs",
  "fieldsScanned",
  "attempts",
  "outcome",
]);
const OUTCOMES = new Set<string>(outcomes);
const nonNeg = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

export function validateScanTiming(input: unknown): ScanTiming | null {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return null;
  const keys = Reflect.ownKeys(input);
  if (
    keys.length !== KEYS.size ||
    keys.some(
      (k) =>
        !KEYS.has(k) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(input, k)!, "value"),
    )
  )
    return null;
  const {
    queueMs,
    scanMs,
    recoveryMs,
    largestBlockerMs,
    fieldsScanned,
    attempts,
    outcome,
  } = input as Record<string, unknown>;
  if (
    !nonNeg(queueMs) ||
    !nonNeg(scanMs) ||
    !nonNeg(recoveryMs) ||
    !nonNeg(largestBlockerMs) ||
    largestBlockerMs > queueMs ||
    !nonNeg(fieldsScanned) ||
    !Number.isInteger(fieldsScanned) ||
    fieldsScanned > MAX_REQUEST_FIELDS ||
    (attempts === 0 && fieldsScanned !== 0) ||
    (outcome === "field-limit" && attempts !== 0) ||
    (attempts !== 0 && attempts !== 1 && attempts !== 2) ||
    typeof outcome !== "string" ||
    !OUTCOMES.has(outcome)
  )
    return null;
  return {
    queueMs,
    scanMs,
    recoveryMs,
    largestBlockerMs,
    fieldsScanned,
    attempts,
    outcome: outcome as ScanTiming["outcome"],
  };
}

export function summarizeScanTimings(
  records: readonly ScanTiming[],
): ScanTimingSummary {
  let completed = 0,
    incomplete = 0,
    neverRan = 0,
    fieldLimitRejections = 0,
    totalFieldsScanned = 0,
    maxFieldsScanned = 0,
    fastCompleted = 0,
    fastBlockedBySingle = 0,
    fastDelayedByMultiple = 0,
    fastDelayedByRecovery = 0;
  for (const r of records) {
    totalFieldsScanned += r.fieldsScanned;
    maxFieldsScanned = Math.max(maxFieldsScanned, r.fieldsScanned);
    if (r.attempts === 0) {
      if (r.outcome === "field-limit") fieldLimitRejections++;
      neverRan += 1;
      incomplete += 1;
    } else if (
      r.outcome !== "clean" &&
      r.outcome !== "redacted" &&
      r.outcome !== "withheld"
    ) {
      incomplete += 1;
    } else {
      completed += 1;
      if (r.scanMs <= 5) {
        fastCompleted += 1;
        if (r.largestBlockerMs >= 25) fastBlockedBySingle += 1;
        else if (r.queueMs >= 25) fastDelayedByMultiple += 1;
        if (r.recoveryMs >= 25) fastDelayedByRecovery += 1;
      }
    }
  }
  return {
    total: records.length,
    completed,
    incomplete,
    neverRan,
    fieldCountSamples: records.length,
    fieldLimitRejections,
    totalFieldsScanned,
    maxFieldsScanned,
    fastCompleted,
    fastBlockedBySingle,
    fastBlockedBySingleRatio: fastCompleted
      ? fastBlockedBySingle / fastCompleted
      : null,
    fastDelayedByMultiple,
    fastDelayedByRecovery,
  };
}

export function createDiagnostics(options?: {
  now?: () => number;
  maxMemoryRecords?: number;
  maxAgeMs?: number;
  history?: { append(record: StoredScanTiming): void };
}) {
  const now = options?.now ?? Date.now;
  const cap = Math.max(1, Math.trunc(options?.maxMemoryRecords ?? 1024));
  const maxAge = Math.max(
    1,
    Math.trunc(options?.maxAgeMs ?? HISTORY_MAX_AGE_MS),
  );
  const ring = new Array<StoredScanTiming | undefined>(cap);
  let head = 0,
    size = 0,
    notice: string | null = null;
  const snapshot = () => {
    const cutoff = Math.trunc(now()) - maxAge;
    const out: StoredScanTiming[] = [];
    for (let i = 0; i < size; i += 1) {
      const item = ring[(head + i) % cap];
      if (item && item.recordedAtMs >= cutoff) out.push({ ...item });
    }
    return out;
  };
  return {
    record(event: ScanTiming): void {
      const valid = validateScanTiming(event);
      if (!valid) {
        notice = FAILURE_NOTICES.invalidEvent;
        return;
      }
      const stored: StoredScanTiming = {
        ...valid,
        recordedAtMs: Math.trunc(now()),
      };
      ring[(head + size) % cap] = stored;
      if (size < cap) size += 1;
      else head = (head + 1) % cap;
      try {
        options?.history?.append({ ...stored });
      } catch {
        notice = FAILURE_NOTICES.storageFailed;
      }
    },
    snapshot,
    summary: () => summarizeScanTimings(snapshot()),
    lastNotice: () => notice,
  };
}

export type DebugResult =
  | { kind: "inactive" }
  | { kind: "withheld"; notice: string }
  | { kind: "screened"; text: string; redacted: boolean };

export function createDebugSession(options: {
  enabled?: boolean;
  expiresAtMs?: number;
  screen: (chunks: readonly string[]) => Promise<ScreeningDecision>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const expiry =
    options.enabled === true && Number.isFinite(options.expiresAtMs)
      ? options.expiresAtMs!
      : null;
  let stopped = expiry === null;
  const isActive = () => {
    if (!stopped && expiry !== null && now() < expiry) return true;
    stopped = true;
    return false;
  };
  return {
    isActive,
    stop: () => {
      stopped = true;
    },
    async screen(chunks: readonly string[]): Promise<DebugResult> {
      if (!isActive()) return { kind: "inactive" };
      try {
        const d = await options.screen(chunks);
        if (isActive() && (d.kind === "clean" || d.kind === "redacted"))
          return {
            kind: "screened",
            text: d.text,
            redacted: d.kind === "redacted",
          };
      } catch {
        // Withhold on screening failure without exposing error text.
      }
      return { kind: "withheld", notice: FAILURE_NOTICES.debugWithheld };
    },
  };
}
