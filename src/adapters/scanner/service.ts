import { createHash } from "node:crypto";
import type { ScanTiming } from "../../diagnostics.ts";
import {
  decide,
  decideAction,
  MAX_FIELDS,
  MAX_REQUEST_FIELDS,
  type ScreeningDecision,
} from "../../protection/screen.ts";
import {
  render,
  renderFields,
  renderFieldViews,
  type FieldDecision,
  type ByteSpan,
  type FixtureTrust,
} from "./findings.ts";
import {
  MAX_INPUT_BYTES,
  MAX_SPANS,
  startHelper,
  type HelperTransport,
} from "./transport.ts";

const capacity = 32;
const byteBudget = 32 * 1024 * 1024;
const attemptMs = 5000;
export const DEFAULT_TIMEOUT_MS = 15_000;
const marker =
  "ghp_" + createHash("sha256").update("readiness").digest("hex").slice(0, 36);
const control = "🗝 GateGoblin\r\nline two\0";

// Explanations are for the caller, never part of a stored timing record.
const notices = {
  unavailable:
    "GateGoblin could not start the scanner. Check the helper installation and try again.",
  overloaded:
    "GateGoblin reached its scan limit. Try a smaller request or wait for pending scans.",
  "field-limit":
    "Too many fields to screen. Request fewer results or reduce the input.",
  expired: "The screening deadline passed. Try a smaller request.",
  failed:
    "GateGoblin could not verify this content. Check the scanner and try again.",
  withheld:
    "Screening would change the action. Remove the flagged value and submit the action again.",
};

const clock = {
  now: () => performance.now(),
  after: (ms: number, callback: () => void) => {
    const timer = setTimeout(callback, Math.ceil(ms));
    return () => clearTimeout(timer);
  },
};

type Options = {
  binary: string;
  diagnostics: { record(event: ScanTiming): void };
  notify?: (message: string) => void;
  trust?: FixtureTrust;
  clock?: typeof clock;
  launch?: typeof startHelper;
};

type ScanOptions = { signal?: AbortSignal; timeoutMs?: number };
// Appended copies replace these original positions in a second ordered scan.
type FieldOptions = ScanOptions & {
  alternatePositions?: readonly number[];
  verify?: object;
};
type Result = ScreeningDecision | FieldDecision;
type Request = {
  use: "action" | "content" | "fields" | "request" | "arguments";
  inputs: readonly string[];
  alternatePositions?: readonly number[];
  verify?: object;
  bytes: number;
  deadline: number;
  signal: AbortSignal | undefined;
  resolve: (decision: Result) => void;
  dispose: () => void;
  timing: ScanTiming;
  since: number;
  blockerMs: number;
};

function timing(outcome: ScanTiming["outcome"]): ScanTiming {
  return {
    queueMs: 0,
    scanMs: 0,
    recoveryMs: 0,
    largestBlockerMs: 0,
    fieldsScanned: 0,
    attempts: 0,
    outcome,
  };
}

// Buffer counts each isolated surrogate as three bytes. Across a chunk
// boundary the pair instead occupies four, even with empty chunks between.
function measure(chunks: readonly string[], limit: number) {
  let bytes = 0;
  let high = false;
  for (const chunk of chunks) {
    if (!chunk.length) continue;
    if (high && /^[\udc00-\udfff]/.test(chunk)) bytes -= 2;
    bytes += Buffer.byteLength(chunk);
    if (bytes > limit) break;
    high = /[\ud800-\udbff]$/.test(chunk);
  }
  return bytes;
}

async function verify(helper: HelperTransport) {
  const marked = `token = ${marker}\n`;
  return (
    render(marked, await helper.scan(marked)) === "token = [REDACTED]\n" &&
    render(control, await helper.scan(control)) === control
  );
}

// One owner per plugin instance. A callback from a retired helper cannot
// dispatch, deliver, or invalidate a request on its replacement.
export function createScanner(options: Options) {
  const { now, after } = options.clock ?? clock;
  const queue: Request[] = [];
  // A redacted result can supply evidence to its own verification once.
  // Neither a retry on a replacement helper nor a new hook inherits it.
  const proofs = new WeakMap<
    object,
    { helper: HelperTransport; clear: Set<string> }
  >();
  let reserved = 0;
  let helper: HelperTransport | undefined;
  let active: Request | undefined;
  let ready = false;
  let verifiedOnce = false;
  let closed = false;
  let delay = 100;
  let stopTimer: (() => void) | undefined;
  let stopping = Promise.resolve();

  function record(event: ScanTiming) {
    try {
      options.diagnostics.record(event);
    } catch {
      // A missing observation must never hold the next request.
    }
  }

  function notify(outcome: ScanTiming["outcome"]) {
    if (
      !options.notify ||
      outcome === "clean" ||
      outcome === "redacted" ||
      outcome === "closed" ||
      outcome === "cancelled"
    )
      return;
    queueMicrotask(() => {
      try {
        options.notify?.(notices[outcome]);
      } catch {
        // An unavailable display cannot change a decision.
      }
    });
  }

  // Settle overlaps on phase boundaries. The same head can run twice;
  // reset its contribution only when it actually leaves the FIFO.
  function account(request: Request, at: number) {
    const elapsed = at - request.since;
    request.since = at;
    const t = request.timing;
    if (!ready) t.recoveryMs += elapsed;
    else if (request === queue[0] && t.attempts) t.scanMs += elapsed;
    else if (queue[0]?.timing.attempts) {
      t.queueMs += elapsed;
      request.blockerMs += elapsed;
      t.largestBlockerMs = Math.max(t.largestBlockerMs, request.blockerMs);
    }
  }

  function finish(
    request: Request,
    outcome: ScanTiming["outcome"],
    result: Result = { kind: "failed" },
  ) {
    const index = queue.indexOf(request);
    if (index < 0) return;
    const at = now();
    account(request, at);
    if (index === 0) {
      for (const other of queue.slice(1)) {
        account(other, at);
        other.blockerMs = 0;
      }
    }
    queue.splice(index, 1);
    reserved -= request.bytes;
    request.dispose();
    request.timing.outcome = outcome;
    request.resolve(result);
    record(request.timing);
    if (outcome !== "unavailable")
      notify(outcome === "expired" && !ready ? "unavailable" : outcome);
  }

  function retryStart() {
    if (closed) return;
    if (!verifiedOnce && delay === 100) notify("unavailable");
    stopTimer = after(delay, start);
    delay = Math.min(delay * 2, 5000);
  }

  function retire(
    current: HelperTransport,
    reason: "failure" | "cancel" | "close",
  ) {
    stopTimer?.();
    const at = now();
    for (const request of queue) account(request, at);
    ready = false;
    active = undefined;
    helper = undefined;
    stopping = current.close();
    // An intentional interruption says nothing about helper health. Only
    // failed attempts and failed starts need the backoff.
    if (reason === "failure") void stopping.then(retryStart);
    if (reason === "cancel") void stopping.then(start);
  }

  function interrupt(current: HelperTransport) {
    if (current !== helper) return;
    const interrupted = active;
    retire(current, "failure");
    if (interrupted && interrupted.deadline <= now())
      finish(interrupted, "expired");
    else if (interrupted?.timing.attempts === 2) finish(interrupted, "failed");
    if (!verifiedOnce) {
      for (const request of [...queue]) finish(request, "unavailable");
    }
  }

  function cancel(request: Request, outcome: "cancelled" | "expired") {
    finish(request, outcome);
    if (request === active && helper) retire(helper, "cancel");
  }

  async function dispatch() {
    const current = helper;
    if (!current || !ready || active) return;
    // Keep ownership through finish(): diagnostics can synchronously enqueue
    // another request after the head has left the queue.
    active = queue[0];
    while (active && active.deadline <= now()) {
      finish(active, "expired");
      active = queue[0];
    }
    const request = active;
    if (!request) return;
    const started = now();
    for (const waiting of queue) waiting.since = started;
    request.timing.attempts = request.timing.attempts === 0 ? 1 : 2;
    const until = started + attemptMs;
    stopTimer = after(attemptMs, () => {
      if (request === queue[0]) interrupt(current);
    });
    let result: Result;
    try {
      const { inputs, use } = request;
      if (use === "request" && inputs.length > 1) {
        // One transfer retains the original standalone boundaries and the
        // LF-joined context. Only a validated batch reply confirms both.
        const proof = request.verify && proofs.get(request.verify);
        if (request.verify) proofs.delete(request.verify);
        const reusable = proof?.helper === current ? proof.clear : undefined;
        const combined = await current.scan(inputs, reusable);
        if (current !== helper || request !== queue[0]) return;
        if (!combined.batch) return interrupt(current);
        const completed =
          combined.batch === "rejected"
            ? inputs.slice(0, combined.prefix)
            : inputs;
        request.timing.fieldsScanned = Math.max(
          request.timing.fieldsScanned,
          completed.filter((field) => field && !reusable?.has(field)).length,
        );
        if (combined.batch === "rejected") result = { kind: "failed" };
        else {
          const clear =
            !request.verify && combined.spans.length
              ? new Set<string>()
              : undefined;
          result = renderFields(
            { fields: inputs, combined, ...(clear && { clear }) },
            options.trust,
            true,
          );
          if (clear?.size && result.kind === "redacted") {
            // Do not keep the original rendered fields alive in the queue.
            result.proof = {};
            proofs.set(result.proof, { helper: current, clear });
          }
        }
      } else if (use === "fields" || use === "request" || use === "arguments") {
        // Retain offsets only. The last scan supplies all bytes for rendering.
        const individual: (readonly ByteSpan[])[] = [];
        let count = 0;
        let scanned = 0;
        for (const field of inputs) {
          let spans: readonly ByteSpan[] = [];
          if (inputs.length > 1 && field) {
            spans = (await current.scan(field)).spans;
            if (current !== helper || request !== queue[0]) return;
            // A retry visits the same fields in order. Count the longest
            // completed prefix, even if the retry stops earlier.
            scanned++;
            request.timing.fieldsScanned = Math.max(
              request.timing.fieldsScanned,
              scanned,
            );
          }
          count += spans.length;
          if (count > MAX_SPANS) break;
          individual.push(spans);
        }
        if (count > MAX_SPANS) result = { kind: "failed" };
        else {
          const positions = request.alternatePositions;
          const originals = positions
            ? inputs.slice(0, -positions.length)
            : inputs;
          const combined = await current.scan(originals.join("\n"));
          if (current !== helper || request !== queue[0]) return;
          // Reuse standalone spans for shared fields. Both joins must finish
          // before consulting fixture trust, which can change during a scan.
          const original = { fields: originals, individual, combined };
          if (positions) {
            const fields = [...originals];
            const spans = individual.slice(0, originals.length);
            for (const [i, position] of positions.entries()) {
              fields[position] = inputs[originals.length + i]!;
              spans[position] = individual[originals.length + i]!;
            }
            const joined = await current.scan(fields.join("\n"));
            if (current !== helper || request !== queue[0]) return;
            result = renderFieldViews(
              original,
              { fields, individual: spans, combined: joined },
              positions,
              options.trust,
            );
          } else {
            result = renderFields(original, options.trust, use === "request");
          }
          if (inputs.length === 1 && inputs[0])
            request.timing.fieldsScanned = 1;
          if (use === "arguments" && result.kind !== "failed")
            result = decideAction(inputs[0]!, result.kind === "redacted");
        }
      } else {
        const input = inputs[0]!;
        const findings = await current.scan(input);
        if (current !== helper || request !== queue[0]) return;
        if (input) request.timing.fieldsScanned = 1;
        result = decide(use, input, render(input, findings, options.trust));
      }
    } catch {
      return interrupt(current);
    }
    stopTimer?.();
    if (now() >= until) return interrupt(current);
    if (request.deadline <= now()) finish(request, "expired");
    else finish(request, result.kind, result);
    active = undefined;
    void dispatch();
  }

  function start() {
    if (closed) return;
    let current: HelperTransport;
    try {
      current = (options.launch ?? startHelper)(options.binary);
    } catch {
      retryStart();
      return;
    }
    helper = current;
    const until = now() + attemptMs;
    stopTimer = after(attemptMs, () => interrupt(current));
    void current.exited.then(() => interrupt(current));
    void verify(current)
      .catch(() => false)
      .then((ok) => {
        if (helper !== current) return;
        if (!ok || now() >= until) return interrupt(current);
        stopTimer?.();
        const at = now();
        for (const request of queue) account(request, at);
        verifiedOnce = true;
        ready = true;
        delay = 100;
        void dispatch();
      });
  }

  function enqueue(request: Request) {
    const abort = () => cancel(request, "cancelled");
    const stop = after(request.deadline - now(), () =>
      cancel(request, "expired"),
    );
    request.signal?.addEventListener("abort", abort, { once: true });
    request.dispose = () => {
      stop();
      request.signal?.removeEventListener("abort", abort);
    };
    reserved += request.bytes;
    queue.push(request);
    if (queue.length === 1) void dispatch();
  }

  function submit(
    use: "fields" | "request",
    chunks: readonly string[],
    options?: FieldOptions,
  ): Promise<FieldDecision>;
  function submit(
    use: "content" | "action" | "arguments",
    chunks: readonly string[],
    options?: ScanOptions,
  ): Promise<ScreeningDecision>;
  function submit(
    use: Request["use"],
    chunks: readonly string[],
    {
      signal,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      alternatePositions,
      verify,
    }: FieldOptions = {},
  ): Promise<Result> {
    const reject = (reason: ScanTiming["outcome"]) => {
      record(timing(reason));
      if (reason !== "unavailable") notify(reason);
      return Promise.resolve<ScreeningDecision>({ kind: "failed" });
    };
    if (closed) return reject("closed");
    if (signal?.aborted) return reject("cancelled");
    if (!(timeoutMs > 0 && timeoutMs <= 2_147_483_647))
      return reject("expired");
    if (!verifiedOnce && !helper) return reject("unavailable");
    if (queue.length >= capacity) return reject("overloaded");
    const deadline = now() + timeoutMs;
    const limit = Math.min(MAX_INPUT_BYTES, byteBudget - reserved);
    const batch = use === "fields" || use === "request" || use === "arguments";
    const maxFields = use === "request" ? MAX_REQUEST_FIELDS : MAX_FIELDS;
    if (batch && chunks.length > maxFields) return reject("field-limit");
    if (batch && !chunks.length) return reject("overloaded");
    if (alternatePositions?.length) {
      const originals = chunks.length - alternatePositions.length;
      let last = -1;
      for (const i of alternatePositions) {
        if (!Number.isInteger(i) || i <= last || i >= originals)
          return reject("failed");
        last = i;
      }
    }
    // Unlike chunks of one delivery, distinct fields must not extend a
    // token at the end of the preceding field. Reserve the separating LFs.
    const bytes = measure(chunks, limit) + (batch ? chunks.length - 1 : 0);
    if (bytes > limit) return reject("overloaded");
    const inputs = batch ? [...chunks] : [chunks.join("")];
    if (inputs.some((input) => !input.isWellFormed())) return reject("failed");
    const since = now();
    if (since >= deadline) return reject("expired");
    const { promise, resolve } = Promise.withResolvers<Result>();
    enqueue({
      use,
      inputs,
      ...(verify && { verify }),
      ...(alternatePositions?.length && {
        alternatePositions: [...alternatePositions],
      }),
      bytes,
      signal,
      deadline,
      since,
      blockerMs: 0,
      timing: timing("failed"),
      resolve,
      dispose: () => {},
    });
    return promise;
  }

  start();
  return {
    // A bounded snapshot can reach the cap before it has a batch to submit.
    recordFieldLimit() {
      record(timing("field-limit"));
    },
    screen(
      use: "action" | "content",
      chunks: readonly string[],
      options?: ScanOptions,
    ) {
      return submit(use, chunks, options);
    },
    screenFields(
      fields: readonly string[],
      options?: Omit<FieldOptions, "verify">,
    ) {
      return submit("fields", fields, options);
    },
    screenRequestFields(
      fields: readonly string[],
      options?: Omit<FieldOptions, "alternatePositions">,
    ) {
      return submit("request", fields, options);
    },
    // The first field is the action. Decoded fields supply additional context.
    screenArguments(fields: readonly string[], options?: ScanOptions) {
      return submit("arguments", fields, options);
    },
    close() {
      if (!closed) {
        closed = true;
        stopTimer?.();
        if (helper) retire(helper, "close");
        for (const request of [...queue]) finish(request, "closed");
      }
      return stopping;
    },
  };
}
