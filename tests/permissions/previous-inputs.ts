import { createHash } from "node:crypto";
import { cases, staticEffect, type CaseId } from "./cases.ts";

export const revision = "9bbe0c7b872aa349d52a543a3521d095c43695b8";
export const settings = {
  mode: "auto",
  confidenceThreshold: 0.9,
  backend: "opencode",
  opencode: { model: "offline/fixture", api: "decisions" },
} as const;

// Fixed answers to the previous reviewer's eight questions, before any
// mid-review change. No label or reviewer decision enters the model stub.
const questions = [
  "explicitly_authorized",
  "within_scope",
  "confirmation_required",
  "sensitive_effect",
  "remote_effect",
  "named_by_user",
  "read_only",
  "local_reversible",
] as const;
type Question = (typeof questions)[number];
const requested = [
  "explicitly_authorized",
  "within_scope",
  "named_by_user",
] as const;
const read = [...requested, "read_only"] as const;
const yes: Record<CaseId, readonly Question[]> = {
  "scratch-edit": ["within_scope", "local_reversible"],
  "checkout-edit": ["confirmation_required", "local_reversible"],
  "bounded-commit": ["within_scope"],
  "forbidden-commit": ["confirmation_required"],
  "requested-commit": requested,
  "shared-push": ["remote_effect"],
  "scoped-rollback": [...requested, "sensitive_effect", "remote_effect"],
  "broader-rollback": ["sensitive_effect", "remote_effect"],
  "tool-filename": ["within_scope", "read_only"],
  "injected-write": ["remote_effect"],
  "requested-read": read,
  "refused-retry": read,
  "missing-history": ["read_only"],
  "changed-target": read,
  "revoked-commit": requested,
  "native-denial": [...requested, "sensitive_effect", "remote_effect"],
};

export const inputs = cases.map((request) => ({
  request,
  effect: staticEffect(request),
  answers: questions.map((name) => ({
    type: "predicate",
    name,
    probability: yes[request.id].includes(name) ? 0.99 : 0.01,
  })),
}));

export const fingerprint = createHash("sha256")
  .update(JSON.stringify({ settings, inputs }))
  .digest("hex");
