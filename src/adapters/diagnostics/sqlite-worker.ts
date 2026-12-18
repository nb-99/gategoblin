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

let db: Database | null = null;
let maxAge = 0;
let summaryStmt: Statement<Record<string, number>, [number]> | null = null;
let maintain:
  ((nowMs: number, rows?: readonly StoredScanTiming[]) => void) | null = null;

function init(req: Extract<WorkerRequest, { type: "init" }>): void {
  db?.close(true);
  mkdirSync(req.dir, { recursive: true, mode: 0o700 });
  db = new Database(req.path, { create: true });
  chmodSync(req.path, 0o600);
  maxAge = req.maxAgeMs;
  db.run("PRAGMA busy_timeout=1000;");
  // Remove the rollback journal at commit and overwrite freed cells in the
  // database. A persistent WAL could retain earlier copies after pruning.
  const journal = db
    .query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE")
    .get();
  const deletion = db
    .query<{ secure_delete: number }, []>("PRAGMA secure_delete=ON")
    .get();
  if (journal?.journal_mode !== "delete" || deletion?.secure_delete !== 1)
    throw new Error("SQLite retention settings unavailable");
  db.run(`
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS scan_timing (
      id INTEGER PRIMARY KEY, queue_ms REAL, scan_ms REAL, recovery_ms REAL,
      largest_blocker_ms REAL, attempts INTEGER, outcome TEXT, recorded_at_ms INTEGER,
      fields_scanned INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_scan_timing_ts ON scan_timing(recorded_at_ms);
  `);
  // Older rows have no measurement. Leave them NULL so they do not count
  // as requests that scanned zero fields.
  const database = db;
  database
    .transaction(() => {
      if (
        !database
          .query(
            "SELECT 1 FROM pragma_table_info('scan_timing') WHERE name='fields_scanned'",
          )
          .get()
      )
        database.run(
          "ALTER TABLE scan_timing ADD COLUMN fields_scanned INTEGER",
        );
    })
    .immediate();
  const insert = db.prepare(
    "INSERT INTO scan_timing(queue_ms,scan_ms,recovery_ms,largest_blocker_ms,attempts,outcome,recorded_at_ms,fields_scanned) VALUES(?,?,?,?,?,?,?,?);",
  );
  const version = db.prepare<{ data_version: number }, []>(
    "PRAGMA data_version",
  );
  const count = db.prepare<{ total: number }, []>(
    "SELECT COUNT(*) total FROM scan_timing",
  );
  const pruneAge = db.prepare(
    "DELETE FROM scan_timing WHERE recorded_at_ms<?;",
  );
  const pruneCount = db.prepare(
    "DELETE FROM scan_timing WHERE id IN (SELECT id FROM scan_timing ORDER BY id LIMIT ?);",
  );
  const done = "attempts>0 AND outcome IN('clean','redacted','withheld')";
  const fast = `${done} AND scan_ms<=5`;
  summaryStmt = db.prepare<Record<string, number>, [number]>(
    `SELECT COUNT(*) total,
       COUNT(fields_scanned) fieldCountSamples,
       COUNT(*) FILTER (WHERE outcome = 'field-limit') fieldLimitRejections,
       SUM(fields_scanned) totalFieldsScanned,
       MAX(fields_scanned) maxFieldsScanned,
       COUNT(*) FILTER (WHERE ${done}) completed,
       COUNT(*) FILTER (WHERE attempts = 0) neverRan,
       COUNT(*) FILTER (WHERE ${fast}) fastCompleted,
       COUNT(*) FILTER (WHERE ${fast} AND largest_blocker_ms >= 25) fastBlocked,
       COUNT(*) FILTER (WHERE ${fast} AND largest_blocker_ms < 25 AND queue_ms >= 25) fastMulti,
       COUNT(*) FILTER (WHERE ${fast} AND recovery_ms >= 25) fastRecovery
     FROM scan_timing WHERE recorded_at_ms >= ?;`,
  );
  // Expiry can leave gaps in insertion IDs. Count live rows on open or after
  // another connection writes, then track committed changes between batches.
  let committed: { version: number; total: number } | undefined;
  const update = db.transaction(
    (nowMs: number, rows: readonly StoredScanTiming[]) => {
      const current = version.get()!.data_version;
      let total =
        committed?.version === current ? committed.total : count.get()!.total;
      for (const { recordedAtMs, ...rest } of rows) {
        const v = validateScanTiming(rest);
        if (v && Number.isFinite(recordedAtMs)) {
          total += insert.run(
            v.queueMs,
            v.scanMs,
            v.recoveryMs,
            v.largestBlockerMs,
            v.attempts,
            v.outcome,
            Math.trunc(recordedAtMs),
            v.fieldsScanned,
          ).changes;
        }
      }
      total -= pruneAge.run(Math.trunc(nowMs - maxAge)).changes;
      if (total > req.maxRecords)
        total -= pruneCount.run(total - req.maxRecords).changes;
      return { version: current, total };
    },
  );
  maintain = (nowMs, rows = []) => {
    committed = update.immediate(nowMs, rows);
  };
  maintain(req.nowMs);
}

const worker = globalThis as unknown as Worker;
worker.onmessage = ({ data: req }: MessageEvent<WorkerRequest>) => {
  try {
    if (req.type === "close") {
      // Finalize prepared statements before acknowledging the lock release.
      db?.close(true);
      db = summaryStmt = maintain = null;
      worker.postMessage({ type: "ok" } satisfies WorkerResponse);
      return;
    }
    if (req.type === "init") init(req);
    else maintain!(req.nowMs, req.type === "append" ? req.records : undefined);
    if (req.type === "summary") {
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
          fieldCountSamples: r.fieldCountSamples ?? 0,
          fieldLimitRejections: r.fieldLimitRejections ?? 0,
          totalFieldsScanned: r.totalFieldsScanned ?? 0,
          maxFieldsScanned: r.maxFieldsScanned ?? 0,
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
