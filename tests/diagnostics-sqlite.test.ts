import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createSqliteHistoryStore,
  resolveTrustedHistoryPath,
  type WorkerLike,
} from "../src/adapters/diagnostics/sqlite-history.ts";
import type {
  WorkerRequest,
  WorkerResponse,
} from "../src/adapters/diagnostics/sqlite-worker.ts";
import {
  createDiagnostics,
  FAILURE_NOTICES,
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_RECORDS,
  type ScanTiming,
} from "../src/diagnostics.ts";
import { syntheticMarkers } from "./screening-corpus.ts";

const makeTiming = (overrides?: Partial<ScanTiming>): ScanTiming => ({
  queueMs: 2,
  scanMs: 3,
  recoveryMs: 0,
  largestBlockerMs: 2,
  attempts: 1,
  fieldsScanned: overrides?.attempts === 0 ? 0 : 1,
  outcome: "clean",
  ...overrides,
});

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "gategoblin-diag-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("disabled history store writes no file", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "disabled.sqlite");
    const history = createSqliteHistoryStore({
      enabled: false,
      path: dbPath,
      trustedRoot: dir,
      checkoutRoot: process.cwd(),
    });
    const sink = createDiagnostics({ history });
    sink.record(makeTiming());
    await history.flush();
    await history.close();
    expect(existsSync(dbPath)).toBe(false);
    expect(sink.snapshot()).toHaveLength(1);
  });
});

test("invalid retention and queue limits never open a database", async () => {
  await withTempDir(async (trustedRoot) => {
    const options = {
      enabled: true,
      trustedRoot,
      checkoutRoot: process.cwd(),
      path: join(trustedRoot, "limits.sqlite"),
    };
    const limits = {
      maxAgeMs: HISTORY_MAX_AGE_MS,
      maxRecords: HISTORY_MAX_RECORDS,
      maxPendingWrites: 1024,
    };
    for (const [key, max] of Object.entries(limits)) {
      for (const invalid of [0, 1.5, max + 1]) {
        const history = createSqliteHistoryStore({
          ...options,
          [key]: invalid,
        });
        await history.close();
        expect(history.lastNotice()).toBe(FAILURE_NOTICES.storageFailed);
        expect(existsSync(options.path)).toBeFalse();
      }
    }
    const allowed = createSqliteHistoryStore({ ...options, ...limits });
    await allowed.close();
    expect(allowed.lastNotice()).toBeNull();
    expect(existsSync(options.path)).toBeTrue();
  });
});

test("an idle store deletes expired rows without a write or summary", async () => {
  await withTempDir(async (trustedRoot) => {
    const path = join(trustedRoot, "idle.sqlite");
    const history = createSqliteHistoryStore({
      enabled: true,
      trustedRoot,
      checkoutRoot: process.cwd(),
      path,
      maxAgeMs: 200,
    });
    try {
      await history.flush();
      createDiagnostics({ history }).record(makeTiming());
      await history.flush();
      using reader = new Database(path, { readonly: true });
      const rows = reader.query("SELECT COUNT(*) AS count FROM scan_timing");
      expect(rows.get()).toEqual({ count: 1 });
      await Bun.sleep(400);
      expect(rows.get()).toEqual({ count: 0 });
      expect(history.lastNotice()).toBeNull();
    } finally {
      await history.close();
    }
  });
});

test("rejects checkout, relative, traversal, URI and symlink paths", async () => {
  await withTempDir((dir) => {
    const trustedRoot = join(dir, "trusted");
    const outside = join(dir, "outside");
    mkdirSync(trustedRoot, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "real.sqlite"), "");
    symlinkSync(join(outside, "real.sqlite"), join(trustedRoot, "link.sqlite"));
    symlinkSync(outside, join(trustedRoot, "dirlink"));

    const checkoutRoot = resolve(process.cwd());
    for (const bad of [
      join(checkoutRoot, "diagnostics.sqlite"),
      "relative.sqlite",
      join(trustedRoot, "..", "outside", "escaped.sqlite"),
      ":memory:",
      `file:${join(trustedRoot, "uri.sqlite")}`,
      `${join(trustedRoot, "null.sqlite")}\0bad`,
      join(trustedRoot, "link.sqlite"),
      join(trustedRoot, "dirlink", "nested.sqlite"),
    ]) {
      expect(
        resolveTrustedHistoryPath(bad, { trustedRoot, checkoutRoot }),
      ).toBeNull();
    }

    const rejected = createSqliteHistoryStore({
      enabled: true,
      path: join(checkoutRoot, "nope.sqlite"),
      trustedRoot,
      checkoutRoot,
    });
    expect(rejected.lastNotice()).toBe(FAILURE_NOTICES.storagePathRejected);
    expect(existsSync(join(checkoutRoot, "nope.sqlite"))).toBe(false);
  });
});

test("a summary cannot advance the store clock", async () => {
  await withTempDir(async (trustedRoot) => {
    const now = () => 3000;
    const history = createSqliteHistoryStore({
      enabled: true,
      trustedRoot,
      checkoutRoot: process.cwd(),
      path: join(trustedRoot, "clock.sqlite"),
      now,
      maxAgeMs: 1500,
    });
    try {
      createDiagnostics({ history, now }).record(makeTiming());
      // @ts-expect-error JavaScript callers can still supply the former cutoff.
      await history.summary(6000);
      expect((await history.summary()).total).toBe(1);
    } finally {
      await history.close();
    }
  });
});

test("clock rollback leaves gaps without evicting live rows below the cap", async () => {
  await withTempDir(async (trustedRoot) => {
    let clock = 3000;
    const now = () => clock;
    const path = join(trustedRoot, "rollback.sqlite");
    const history = createSqliteHistoryStore({
      enabled: true,
      trustedRoot,
      checkoutRoot: process.cwd(),
      path,
      now,
      maxAgeMs: 1500,
      maxRecords: 3,
    });
    const sink = createDiagnostics({ history, now });
    try {
      for (const [index, time] of [3000, 1000, 3000, 3001].entries()) {
        clock = time;
        sink.record(makeTiming({ scanMs: index + 1 }));
        await history.flush();
      }
      using reader = new Database(path, { readonly: true });
      const rows = reader.query("SELECT scan_ms FROM scan_timing ORDER BY id");
      expect(rows.values()).toEqual([[1], [3], [4]]);
      clock = 2900;
      sink.record(makeTiming({ scanMs: 5 }));
      await history.flush();
      expect(rows.values()).toEqual([[3], [4], [5]]);
      expect(history.lastNotice()).toBeNull();
    } finally {
      await history.close();
    }
  });
});

test("pruning clears evicted and expired outcomes from active SQLite files", async () => {
  await withTempDir(async (trustedRoot) => {
    let clock = 3000;
    const now = () => clock;
    const path = join(trustedRoot, "files.sqlite");
    // Reopen a database created with the previous persistent journal mode.
    {
      using prior = new Database(path);
      prior.run("PRAGMA journal_mode=WAL; CREATE TABLE prior(id INTEGER);");
    }
    const history = createSqliteHistoryStore({
      enabled: true,
      trustedRoot,
      checkoutRoot: process.cwd(),
      path,
      now,
      maxAgeMs: 1500,
      maxRecords: 1,
    });
    const sink = createDiagnostics({ history, now });
    const contains = (value: string) =>
      [path, `${path}-wal`, `${path}-journal`, `${path}-shm`].some(
        (file) => existsSync(file) && readFileSync(file).includes(value),
      );
    try {
      sink.record(makeTiming({ outcome: "redacted" }));
      await history.flush();
      expect(contains("redacted")).toBeTrue();
      sink.record(makeTiming({ outcome: "withheld" }));
      await history.flush();
      expect(contains("redacted")).toBeFalse();
      expect(contains("withheld")).toBeTrue();
      clock += 1501;
      expect((await history.summary()).total).toBe(0);
      expect(contains("withheld")).toBeFalse();
      expect(history.lastNotice()).toBeNull();
    } finally {
      await history.close();
    }
  });
});

test("history upgrades preserve old timings without inventing field counts", async () => {
  await withTempDir(async (trustedRoot) => {
    const path = join(trustedRoot, "legacy.sqlite");
    {
      using prior = new Database(path);
      prior.run(`CREATE TABLE scan_timing (
        id INTEGER PRIMARY KEY, queue_ms REAL, scan_ms REAL, recovery_ms REAL,
        largest_blocker_ms REAL, attempts INTEGER, outcome TEXT, recorded_at_ms INTEGER
      ); INSERT INTO scan_timing VALUES(1,0,2,0,0,1,'clean',1000);`);
    }
    const now = () => 1001;
    const history = createSqliteHistoryStore({
      enabled: true,
      trustedRoot,
      path,
      checkoutRoot: process.cwd(),
      now,
    });
    try {
      createDiagnostics({ history, now }).record(
        makeTiming({ fieldsScanned: 316 }),
      );
      expect(await history.summary()).toMatchObject({
        total: 2,
        completed: 2,
        fieldCountSamples: 1,
        totalFieldsScanned: 316,
        maxFieldsScanned: 316,
      });
      using reader = new Database(path, { readonly: true });
      expect(
        reader
          .query("SELECT fields_scanned FROM scan_timing ORDER BY id")
          .values(),
      ).toEqual([[null], [316]]);
    } finally {
      await history.close();
    }
  });
});

test("persists allowlisted records across reopen, summarizes in SQLite and enforces count and age limits", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "history.sqlite");
    let clock = 10_000;

    const firstHistory = createSqliteHistoryStore({
      enabled: true,
      path: dbPath,
      trustedRoot: dir,
      checkoutRoot: process.cwd(),
      maxAgeMs: 1_000,
      maxRecords: 3,
      now: () => clock,
    });
    const first = createDiagnostics({
      now: () => clock,
      history: firstHistory,
    });

    first.record(makeTiming({ scanMs: 1 }));
    clock = 10_200;
    first.record(
      makeTiming({
        scanMs: 2,
        queueMs: 30,
        largestBlockerMs: 30,
        fieldsScanned: 217,
        outcome: "redacted",
      }),
    );
    clock = 10_400;
    first.record({ ...makeTiming(), extra: syntheticMarkers[0] } as ScanTiming);
    clock = 10_600;
    first.record(makeTiming({ scanMs: 3, outcome: "withheld" }));
    clock = 10_800;
    first.record(
      makeTiming({ scanMs: 0, attempts: 0, outcome: "field-limit" }),
    );
    await firstHistory.flush();
    await firstHistory.close();

    const rawDb = new Database(dbPath);
    try {
      // A new writer must be able to take the lock as soon as close resolves.
      rawDb.run("BEGIN IMMEDIATE; ROLLBACK;");
      const rows = rawDb.query("SELECT * FROM scan_timing;").all();
      expect(rows).toHaveLength(3);
      for (const marker of syntheticMarkers) {
        expect(JSON.stringify(rows).includes(marker)).toBe(false);
      }
    } finally {
      rawDb.close();
    }

    // Reopen: count limit retained the redacted, withheld and field-limit rows.
    clock = 10_900;
    const secondHistory = createSqliteHistoryStore({
      enabled: true,
      path: dbPath,
      trustedRoot: dir,
      checkoutRoot: process.cwd(),
      maxAgeMs: 1_000,
      maxRecords: 3,
      now: () => clock,
    });

    expect(await secondHistory.summary()).toEqual({
      total: 3,
      completed: 2,
      incomplete: 1,
      neverRan: 1,
      fieldCountSamples: 3,
      fieldLimitRejections: 1,
      totalFieldsScanned: 218,
      maxFieldsScanned: 217,
      fastCompleted: 2,
      fastBlockedBySingle: 1,
      fastBlockedBySingleRatio: 0.5,
      fastDelayedByMultiple: 0,
      fastDelayedByRecovery: 0,
    });

    // Advance clock so only the 10_800 neverRan record remains unexpired.
    clock = 11_700;
    expect(await secondHistory.summary()).toEqual({
      total: 1,
      completed: 0,
      incomplete: 1,
      neverRan: 1,
      fieldCountSamples: 1,
      fieldLimitRejections: 1,
      totalFieldsScanned: 0,
      maxFieldsScanned: 0,
      fastCompleted: 0,
      fastBlockedBySingle: 0,
      fastBlockedBySingleRatio: null,
      fastDelayedByMultiple: 0,
      fastDelayedByRecovery: 0,
    });
    await secondHistory.close();
  });
});

test("drops writes when slow worker saturates queue and degrades cleanly on storage failure", async () => {
  await withTempDir(async (dir) => {
    const releaseAppends: Array<() => void> = [];
    const slowWorker: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(msg: WorkerRequest) {
        if (msg.type === "init" || msg.type === "close") {
          this.onmessage?.({
            data: { type: "ok" },
          } as MessageEvent<WorkerResponse>);
        } else if (msg.type === "append") {
          releaseAppends.push(() =>
            this.onmessage?.({
              data: { type: "ok" },
            } as MessageEvent<WorkerResponse>),
          );
        }
      },
      terminate() {},
    };

    const slowHistory = createSqliteHistoryStore({
      enabled: true,
      path: join(dir, "slow.sqlite"),
      trustedRoot: dir,
      checkoutRoot: process.cwd(),
      maxPendingWrites: 2,
      createWorker: () => slowWorker,
    });
    const slowSink = createDiagnostics({ history: slowHistory });

    for (let i = 1; i <= 5; i += 1) slowSink.record(makeTiming({ scanMs: i }));
    expect(slowSink.snapshot()).toHaveLength(5);
    expect(slowHistory.lastNotice()).toBe(FAILURE_NOTICES.storageSaturated);
    const flushed = slowHistory.flush();
    while (releaseAppends.length > 0) releaseAppends.shift()?.();
    await flushed;
    await slowHistory.close();

    let terminated = false;
    const brokenWorker: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(msg: WorkerRequest) {
        if (msg.type === "init") {
          this.onmessage?.({
            data: { type: "error" },
          } as MessageEvent<WorkerResponse>);
        }
      },
      terminate() {
        terminated = true;
      },
    };
    const brokenHistory = createSqliteHistoryStore({
      enabled: true,
      path: join(dir, "broken.sqlite"),
      trustedRoot: dir,
      checkoutRoot: process.cwd(),
      createWorker: () => brokenWorker,
    });
    const brokenSink = createDiagnostics({ history: brokenHistory });
    expect(() => brokenSink.record(makeTiming())).not.toThrow();
    expect(terminated).toBe(true);
    expect(brokenHistory.lastNotice()).toBe(FAILURE_NOTICES.storageFailed);
    expect(brokenHistory.lastNotice()?.includes(dir)).toBe(false);
    expect((await brokenHistory.summary()).total).toBe(0);
    await brokenHistory.close();
  });
});
