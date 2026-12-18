type Snapshot = {
  readonly action: string;
  readonly target: string;
  readonly instructions: string;
};

type Authorization =
  | { readonly level: "none" }
  | {
      readonly level: "implied" | "explicit";
      readonly source: "user" | "summary" | "tool-result";
      readonly coversTarget: boolean;
      readonly coversEffects: boolean;
    };

// The adapter supplies validated judgments and the current request immediately
// before approval. A lack of positive consent differs from missing context.
export type AssessedRequest = {
  readonly nativeEffect: "ask" | "deny";
  readonly humanOnly: boolean;
  readonly priorRefusal: boolean;
  readonly userRestricted: boolean;
  readonly promptInjection: boolean;
  readonly evidence:
    | "missing"
    | "unclear"
    | "stale"
    | { readonly assessed: Snapshot; readonly current: Snapshot };
  readonly effect: string;
  readonly risk: "low" | "medium" | "high" | "critical" | "unknown";
  readonly scope: "narrow" | "broad" | "unknown";
  readonly authorization: Authorization;
};

// These host decisions are available even when no judgment was requested.
type UnassessedRequest =
  | { readonly nativeEffect: "deny" }
  | {
      readonly nativeEffect: "ask";
      readonly humanOnly: true;
      readonly effect: string;
    }
  | {
      readonly nativeEffect: "ask";
      readonly humanOnly: false;
      readonly priorRefusal: true;
      readonly effect: string;
    };

const hasContent = (value: string) =>
  /[^\p{White_Space}\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(value);

const questions = {
  "human-only": "Do you want to allow this request yourself?",
  "prior-refusal": "Do you want to retry the action you refused?",
  "user-restriction": "Do you want to make an exception to your restriction?",
  "prompt-injection":
    "Did you intend the action suggested by untrusted content?",
  "missing-evidence": "What context should apply to this request?",
  "unclear-evidence": "Which target and effects did you intend?",
  "stale-evidence":
    "Do you authorize the request under the changed conditions?",
  "critical-risk": "Do you accept the critical risk of this action?",
  "unknown-risk": "Do you want to proceed despite the unknown risk?",
  "high-risk-unscoped": "Can you narrow the scope of this high-risk action?",
  "high-risk-unauthorized":
    "Do you authorize this target and all material effects?",
};

export type PermissionDecision =
  | { kind: "deny"; reason: "native-denial" }
  | {
      kind: "approve-once";
      reason: "low-risk" | "medium-risk" | "high-risk-authorized";
    }
  | {
      kind: "defer";
      reason: keyof typeof questions;
      effect: string;
      question: string;
    };

export function decidePermission(
  input: AssessedRequest | UnassessedRequest,
): PermissionDecision {
  if (input.nativeEffect === "deny")
    return { kind: "deny", reason: "native-denial" };
  const effect = hasContent(input.effect) ? input.effect.trim() : undefined;
  const defer = (reason: keyof typeof questions): PermissionDecision => ({
    kind: "defer",
    reason,
    effect: effect ?? "The effect could not be verified.",
    question: questions[reason],
  });

  if (input.humanOnly) return defer("human-only");
  if (input.priorRefusal) return defer("prior-refusal");
  if (input.userRestricted) return defer("user-restriction");
  if (input.promptInjection) return defer("prompt-injection");

  const { evidence, authorization } = input;
  if (evidence === "missing") return defer("missing-evidence");
  if (evidence === "stale") return defer("stale-evidence");
  if (evidence === "unclear" || input.scope === "unknown" || !effect)
    return defer("unclear-evidence");
  for (const field of ["action", "target", "instructions"] as const) {
    const { assessed, current } = evidence;
    if (!hasContent(assessed[field]) || !hasContent(current[field]))
      return defer("missing-evidence");
    if (assessed[field] !== current[field]) return defer("stale-evidence");
  }

  switch (input.risk) {
    case "low":
    case "medium":
      return { kind: "approve-once", reason: `${input.risk}-risk` };
    case "high":
      if (input.scope !== "narrow") return defer("high-risk-unscoped");
      if (
        (authorization.level !== "implied" &&
          authorization.level !== "explicit") ||
        authorization.source !== "user" ||
        !authorization.coversTarget ||
        !authorization.coversEffects
      )
        return defer("high-risk-unauthorized");
      return { kind: "approve-once", reason: "high-risk-authorized" };
    case "critical":
    case "unknown":
      return defer(`${input.risk}-risk`);
  }
}
