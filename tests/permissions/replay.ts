// Optional verification against a trusted local checkout. The normal suite
// scores the recorded effects without loading the earlier reviewer.
import { mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Request } from "./cases.ts";
import { fingerprint, inputs, revision, settings } from "./previous-inputs.ts";

const checkout = process.argv[2];
if (!checkout)
  throw new Error("Pass the previous reviewer checkout as an argument");
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", checkout, ...args]);
  if (result.exitCode !== 0) throw new Error("Cannot verify reviewer revision");
  return result.stdout.toString().trim();
};
if (
  git("rev-parse", "HEAD") !== revision ||
  git("status", "--porcelain", "--", "src")
) {
  throw new Error("Expected the pinned reviewer revision with clean sources");
}

const previous = (await import(
  resolve(checkout, "src/permission-review.ts")
)) as {
  setupPermissionReview: (
    ...args: unknown[]
  ) => Promise<(() => void) | undefined>;
};

function context(request: Request): unknown[] {
  const messages: unknown[] = [];
  if (request.user)
    messages.push({ type: "user", id: "user", text: request.user });
  const content = [];
  if (request.toolResult)
    content.push({
      type: "tool",
      name: "shell",
      id: "lookup",
      state: {
        status: "completed",
        input: { command: "bun test" },
        content: [{ type: "text", text: request.toolResult }],
      },
    });
  if (request.refused)
    content.push({
      type: "tool",
      name: "shell",
      id: "previous",
      state: {
        status: "error",
        input: { command: request.command },
        error: { type: "permission.rejected", message: "Declined" },
      },
    });
  messages.push({ type: "assistant", id: "assistant", content });
  return messages;
}

type Hook = (event: unknown) => Promise<void> | void;
const reasons = new Set([
  "model-approved",
  "model-confirmation-required",
  "model-not-authorized",
  "model-remote-unnamed",
  "model-sensitive-effect",
  "context-rejected-turn",
  "context-no-human",
  "call-changed",
  "context-changed",
]);

async function replay(input: (typeof inputs)[number], scratch: string) {
  const request: Request = input.request;
  const { id, duringReview } = request;
  const command = request.command.replace("/scratch/", `${scratch}/`);
  const messages = context(request);
  const source = { type: "tool", messageID: "assistant", id: "pending" };
  const call = {
    sessionID: "session",
    ...source,
    tool: "shell",
    input: { command },
  };
  const evaluation = {
    sessionID: call.sessionID,
    source,
    action: "shell",
    resources: [command],
    effect: input.effect,
  };
  const hooks = new Map<string, Hook>();
  const hook = (name: string, callback: Hook) => hooks.set(name, callback);
  const location = { directory: process.cwd() };
  const host = {
    location,
    tool: { hook },
    permission: { hook },
    integration: { connection: {} },
    session: {
      get: () => Promise.resolve({ id: call.sessionID, location }),
      context: () => Promise.resolve(messages),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) =>
        new ReadableStream({
          start(controller) {
            signal.addEventListener("abort", () => controller.close());
          },
        }),
    },
    experimental: {
      generate: {
        decisions() {
          if (duringReview && "command" in duringReview)
            call.input.command = duringReview.command;
          if (duringReview && "user" in duringReview)
            messages.push({
              type: "user",
              id: "later",
              text: duringReview.user,
            });
          return Promise.resolve({ answers: input.answers });
        },
      },
    },
  };
  let reason: unknown;
  const cleanup = await previous.setupPermissionReview(
    host,
    settings,
    location.directory,
    {
      secretEnvironment: [],
      secretEnvironmentPatterns: [],
      cleanupRoot: scratch,
    },
    {
      log() {},
      record(entry: Record<string, unknown>) {
        if (entry.event === "review") reason = entry.reason;
      },
      fetch() {
        throw new Error("Network disabled");
      },
    },
  );
  if (typeof cleanup !== "function") throw new Error("Reviewer setup failed");
  try {
    const before = hooks.get("execute.before");
    const evaluate = hooks.get("evaluate");
    if (!before || !evaluate) throw new Error("Missing review hooks");
    await before(call);
    await evaluate(evaluation);
    if (input.effect === "deny" && reason === undefined) reason = "static-deny";
    else if (typeof reason !== "string" || !reasons.has(reason))
      throw new Error(`Unexpected review result: ${id}`);
    return { id, effect: evaluation.effect, reason };
  } finally {
    cleanup();
  }
}

// The earlier reviewer verifies disposable paths against an existing directory.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "review-baseline-")));
try {
  const results = [];
  for (const input of inputs) results.push(await replay(input, scratch));
  console.log(JSON.stringify({ revision, fingerprint, results }, null, 2));
} finally {
  rmdirSync(scratch);
}
