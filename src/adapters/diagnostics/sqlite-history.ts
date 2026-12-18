import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  FAILURE_NOTICES,
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_RECORDS,
  summarizeScanTimings,
  validateScanTiming,
  type ScanTimingSummary,
  type StoredScanTiming,
} from "../../diagnostics.ts";
import type { WorkerRequest, WorkerResponse } from "./sqlite-worker.ts";

export type WorkerLike = {
  postMessage(message: WorkerRequest): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  unref?: () => void;
};

const isWithin = (target: string, parent: string) => {
  const rel = relative(parent, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p);
  } catch (e: unknown) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw e;
  }
};

export function resolveTrustedHistoryPath(
  rawPath: string,
  options: { trustedRoot: string; checkoutRoot: string },
): { path: string; dir: string } | null {
  if (
    !rawPath ||
    rawPath.includes("\0") ||
    rawPath === ":memory:" ||
    rawPath.startsWith("file:") ||
    !isAbsolute(rawPath) ||
    !isAbsolute(options.trustedRoot) ||
    !isAbsolute(options.checkoutRoot)
  )
    return null;
  const root = resolve(options.trustedRoot);
  const checkout = resolve(options.checkoutRoot);
  const target = resolve(rawPath);
  if (target === root || !isWithin(target, root) || isWithin(target, checkout))
    return null;
  try {
    const checkoutReal = realpathSync(checkout);
    if (isWithin(target, checkoutReal)) return null;
    let cur = root;
    const parts = relative(root, target).split(sep).filter(Boolean);
    const checks: Array<[string, boolean]> = [
      [root, false],
      ...parts.map((part, i): [string, boolean] => [
        (cur = join(cur, part)),
        i === parts.length - 1,
      ]),
      [`${target}-wal`, true],
      [`${target}-shm`, true],
      [`${target}-journal`, true],
    ];
    for (const [p, isFile] of checks) {
      const st = lstatOrNull(p);
      if (st && (isFile ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()))
        return null;
    }
    let anc = dirname(target);
    while (!lstatOrNull(anc) && dirname(anc) !== anc) anc = dirname(anc);
    return isWithin(realpathSync(anc), checkoutReal)
      ? null
      : { path: target, dir: dirname(target) };
  } catch {
    return null;
  }
}

const empty = (): ScanTimingSummary => summarizeScanTimings([]);
const noop = (notice: string | null = null) => ({
  append: () => undefined,
  summary: () => Promise.resolve(empty()),
  lastNotice: () => notice,
  flush: () => Promise.resolve(),
  close: () => Promise.resolve(),
});

export function createSqliteHistoryStore(options?: {
  enabled?: boolean;
  path?: string;
  trustedRoot?: string;
  checkoutRoot?: string;
  maxAgeMs?: number;
  maxRecords?: number;
  maxPendingWrites?: number;
  now?: () => number;
  createWorker?: () => WorkerLike;
}) {
  if (options?.enabled !== true) return noop();
  if (!options.path || !options.trustedRoot || !options.checkoutRoot)
    return noop(FAILURE_NOTICES.storagePathRejected);
  const maxAgeMs = options.maxAgeMs ?? HISTORY_MAX_AGE_MS,
    maxRecords = options.maxRecords ?? HISTORY_MAX_RECORDS,
    maxPending = options.maxPendingWrites ?? 1024;
  if (
    maxAgeMs > HISTORY_MAX_AGE_MS ||
    maxRecords > HISTORY_MAX_RECORDS ||
    maxPending > 1024 ||
    ![maxAgeMs, maxRecords, maxPending].every(
      (n) => Number.isInteger(n) && n > 0,
    )
  )
    return noop(FAILURE_NOTICES.storageFailed);
  const resolved = resolveTrustedHistoryPath(options.path, {
    trustedRoot: options.trustedRoot,
    checkoutRoot: options.checkoutRoot,
  });
  if (!resolved) return noop(FAILURE_NOTICES.storagePathRejected);

  let worker: WorkerLike;
  try {
    worker =
      options.createWorker?.() ??
      new Worker(
        new URL(
          import.meta.url.endsWith(".ts")
            ? "./sqlite-worker.ts"
            : "./sqlite-worker.js",
          import.meta.url,
        ),
        {
          type: "module",
        },
      );
    worker.unref?.();
  } catch {
    return noop(FAILURE_NOTICES.storageFailed);
  }

  const now = options.now ?? Date.now;
  let state: "init" | "ready" | "failed" | "closed" = "init",
    inFlight = false,
    notice: string | null = null;
  const pending: StoredScanTiming[] = [],
    flushers: Array<() => void> = [],
    replies: Array<(m: WorkerResponse) => void> = [];

  let closing: Promise<void> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt: number | undefined;
  const fail = () => {
    if (state === "failed" || state === "closed") return;
    state = "failed";
    clearTimeout(timeout);
    clearTimeout(expiry);
    inFlight = false;
    pending.length = 0;
    notice = FAILURE_NOTICES.storageFailed;
    while (flushers.length) flushers.shift()?.();
    while (replies.length) replies.shift()?.({ type: "error" });
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
  };
  const send = (req: WorkerRequest, onReply: (m: WorkerResponse) => void) => {
    if (!replies.length) timeout = setTimeout(fail, 2000);
    replies.push(onReply);
    try {
      worker.postMessage(req);
    } catch {
      fail();
    }
  };
  const pump = () => {
    if (state !== "ready" || inFlight) return;
    if (!pending.length) {
      while (flushers.length) flushers.shift()?.();
      return;
    }
    inFlight = true;
    send({ type: "append", records: pending.splice(0), nowMs: now() }, (m) => {
      if (m.type === "error") fail();
      else {
        inFlight = false;
        pump();
      }
    });
  };

  function scheduleExpiry(at: number | undefined) {
    if (closing || state === "failed" || scheduledAt === at) return;
    clearTimeout(expiry);
    scheduledAt = at;
    if (at === undefined) return;
    // A 90-day window exceeds the maximum delay of one timer.
    const delay = Math.min(2_147_483_647, Math.max(1, at - now()));
    expiry = setTimeout(() => {
      scheduledAt = undefined;
      if (state === "ready" && !closing)
        send({ type: "prune", nowMs: now() }, () => {});
    }, delay);
    expiry.unref();
  }

  worker.onmessage = (e) => {
    if (e.data.type === "error") return fail();
    clearTimeout(timeout);
    const receive = replies.shift();
    if (replies.length) timeout = setTimeout(fail, 2000);
    if (e.data.type === "ok") scheduleExpiry(e.data.nextExpiryMs);
    receive?.(e.data);
  };
  worker.onerror = fail;
  send(
    {
      type: "init",
      path: resolved.path,
      dir: resolved.dir,
      maxAgeMs,
      maxRecords,
      nowMs: now(),
    },
    (m) => {
      if (m.type === "error") fail();
      else if (state === "init") {
        state = "ready";
        pump();
      }
    },
  );
  const flush = (): Promise<void> =>
    state === "failed" ||
    state === "closed" ||
    (state === "ready" && !inFlight && !pending.length)
      ? Promise.resolve()
      : new Promise((r) => flushers.push(r));

  return {
    append(record: StoredScanTiming) {
      if (closing || state === "closed") return;
      if (state === "failed") {
        notice = FAILURE_NOTICES.storageFailed;
        return;
      }
      if (pending.length >= maxPending) {
        notice = FAILURE_NOTICES.storageSaturated;
        return;
      }
      const { recordedAtMs, ...rest } = record;
      const v = validateScanTiming(rest);
      if (v && Number.isFinite(recordedAtMs)) {
        pending.push({ ...v, recordedAtMs: Math.trunc(recordedAtMs) });
        if (state === "ready") pump();
      }
    },
    async summary(nowMs = now()) {
      if (closing) return empty();
      await flush();
      if (state !== "ready") return empty();
      return new Promise<ScanTimingSummary>((res) =>
        send({ type: "summary", nowMs: Math.trunc(nowMs) }, (m) =>
          res(m.type === "summary" ? m.summary : empty()),
        ),
      );
    },
    lastNotice: () => notice,
    flush,
    close() {
      clearTimeout(expiry);
      closing ??= flush().then(async () => {
        if (state !== "ready") return;
        await new Promise<void>((res) => send({ type: "close" }, () => res()));
        if (state === "ready") {
          state = "closed";
          worker.terminate();
        }
      });
      return closing;
    },
  };
}
