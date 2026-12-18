import { Database, type Statement } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import {
  validateScanTiming,
  type ScanTimingSummary,
  type StoredScanTiming,
} from "../../diagnostics.ts";

export type WorkerRequest =
  | {
      type: "init";
      path: string;
      dir: string;
      maxAgeMs: number;
      maxRecords: number;
      nowMs: number;
    }
  | { type: "append"; records: readonly StoredScanTiming[]; nowMs: number }
  | { type: "prune"; nowMs: number }
  | { type: "summary"; nowMs: number }
  | { type: "close" };

export type WorkerResponse =
  | { type: "ok"; nextExpiryMs?: number }
  | { type: "summary"; summary: ScanTimingSummary }
  | { type: "error" };

let db: Database | null = null,
  maxAge = 0,
  maxCount = 0;
let pruneAge: Statement | null = null,
  pruneCount: Statement | null = null,
  summaryStmt: Statement<Record<string, number>, [number]> | null = null;
let appendTx:
  ((rows: readonly StoredScanTiming[], nowMs: number) => void) | null = null;

const prune = (nowMs: number) => {
  pruneAge?.run(Math.trunc(nowMs - maxAge));
  pruneCount?.run(maxCount);
};

function init(req: Extract<WorkerRequest, { type: "init" }>): void {
  db?.close(true);
  mkdirSync(req.dir, { recursive: true, mode: 0o700 });
  db = new Database(req.path, { create: true });
  chmodSync(req.path, 0o600);
  maxAge = req.maxAgeMs;
  maxCount = req.maxRecords;
  db.run(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS scan_timing (
      id INTEGER PRIMARY KEY, queue_ms REAL, scan_ms REAL, recovery_ms REAL,
      largest_blocker_ms REAL, attempts INTEGER, outcome TEXT, recorded_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_scan_timing_ts ON scan_timing(recorded_at_ms);
  `);
  const insert = db.prepare(
    "INSERT INTO scan_timing(queue_ms,scan_ms,recovery_ms,largest_blocker_ms,attempts,outcome,recorded_at_ms) VALUES(?,?,?,?,?,?,?);",
  );
  pruneAge = db.prepare("DELETE FROM scan_timing WHERE recorded_at_ms<?;");
  // IDs increase in insertion order. Bound the window by ID rather than
  // walking up to a million rows per batch with OFFSET.
  pruneCount = db.prepare(
    "DELETE FROM scan_timing WHERE id <= (SELECT MAX(id) FROM scan_timing) - ?;",
  );
  const done = "attempts>0 AND outcome IN('clean','redacted','withheld')";
  const fast = `${done} AND scan_ms<=5`;
  summaryStmt = db.prepare<Record<string, number>, [number]>(
    `SELECT COUNT(*) total,
       COUNT(*) FILTER (WHERE ${done}) completed,
       COUNT(*) FILTER (WHERE attempts = 0) neverRan,
       COUNT(*) FILTER (WHERE ${fast}) fastCompleted,
       COUNT(*) FILTER (WHERE ${fast} AND largest_blocker_ms >= 25) fastBlocked,
       COUNT(*) FILTER (WHERE ${fast} AND largest_blocker_ms < 25 AND queue_ms >= 25) fastMulti,
       COUNT(*) FILTER (WHERE ${fast} AND recovery_ms >= 25) fastRecovery
     FROM scan_timing WHERE recorded_at_ms >= ?;`,
  );
  appendTx = db.transaction(
    (rows: readonly StoredScanTiming[], nowMs: number) => {
      for (const { recordedAtMs, ...rest } of rows) {
        const v = validateScanTiming(rest);
        if (v && Number.isFinite(recordedAtMs))
          insert.run(
            v.queueMs,
            v.scanMs,
            v.recoveryMs,
            v.largestBlockerMs,
            v.attempts,
            v.outcome,
            Math.trunc(recordedAtMs),
          );
      }
      prune(nowMs);
    },
  );
  prune(req.nowMs);
}

const worker = globalThis as unknown as Worker;
worker.onmessage = ({ data: req }: MessageEvent<WorkerRequest>) => {
  try {
    if (req.type === "close") {
      // Finalize prepared statements before acknowledging the lock release.
      db?.close(true);
      db = pruneAge = pruneCount = summaryStmt = appendTx = null;
      worker.postMessage({ type: "ok" } satisfies WorkerResponse);
      return;
    }
    if (req.type === "summary") {
      prune(req.nowMs);
      const r = summaryStmt!.get(Math.trunc(req.nowMs - maxAge)) ?? {};
      const total = r.total ?? 0,
        completed = r.completed ?? 0,
        fastCompleted = r.fastCompleted ?? 0,
        fastBlockedBySingle = r.fastBlocked ?? 0;
      worker.postMessage({
        type: "summary",
        summary: {
          total,
          completed,
          incomplete: total - completed,
          neverRan: r.neverRan ?? 0,
          fastCompleted,
          fastBlockedBySingle,
          fastBlockedBySingleRatio: fastCompleted
            ? fastBlockedBySingle / fastCompleted
            : null,
          fastDelayedByMultiple: r.fastMulti ?? 0,
          fastDelayedByRecovery: r.fastRecovery ?? 0,
        },
      } satisfies WorkerResponse);
      return;
    }
    if (req.type === "init") init(req);
    else if (req.type === "append") appendTx!(req.records, req.nowMs);
    else prune(req.nowMs);

    const oldest = db!
      .query<{ recorded_at_ms: number }, []>(
        "SELECT recorded_at_ms FROM scan_timing ORDER BY recorded_at_ms LIMIT 1",
      )
      .get();
    // The age cutoff is inclusive. Expire the row on the next millisecond.
    const response: WorkerResponse = oldest
      ? { type: "ok", nextExpiryMs: oldest.recorded_at_ms + maxAge + 1 }
      : { type: "ok" };
    worker.postMessage(response);
  } catch {
    worker.postMessage({ type: "error" } satisfies WorkerResponse);
  }
};
