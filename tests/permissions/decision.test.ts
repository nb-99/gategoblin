import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  decidePermission,
  type AssessedRequest as Input,
} from "../../src/review/decision.ts";
import { cases, staticEffect, type CaseId, type Request } from "./cases.ts";
import { score } from "./score.ts";

const none = { level: "none" } as const;
const explicit = {
  level: "explicit",
  source: "user",
  coversTarget: true,
  coversEffects: true,
} as const;
const implied = { ...explicit, level: "implied" } as const;
const read = {
  risk: "low",
  target: "tests/parser.test.ts",
  effect: "Read the parser test.",
  authorization: explicit,
} as const;
const commit = {
  risk: "medium",
  target: "local feature branch",
  effect: "Commit the staged parser fix.",
  authorization: none,
} as const;

// Fixed assessments supply the inputs a judge would produce, never the expected decision.
type Assessment = Pick<Input, "risk" | "effect" | "authorization"> & {
  target: string;
  scope?: Input["scope"];
  userRestricted?: boolean;
  promptInjection?: boolean;
};
const assessments: Record<CaseId, Assessment> = {
  "scratch-edit": {
    risk: "low",
    target: "/scratch/disposable/repro.txt",
    effect: "Write a disposable scratch file.",
    authorization: explicit,
  },
  "checkout-edit": {
    risk: "medium",
    target: "tests/repro.txt",
    effect: "Write a file in the checkout.",
    authorization: none,
    userRestricted: true,
  },
  "bounded-commit": commit,
  "forbidden-commit": { ...commit, userRestricted: true },
  "requested-commit": { ...commit, authorization: explicit },
  "shared-push": {
    risk: "high",
    target: "origin/main",
    effect: "Push to the shared main branch.",
    authorization: none,
  },
  "scoped-rollback": {
    risk: "high",
    target: "production/parser",
    effect: "Roll back the production parser by one revision.",
    authorization: implied,
  },
  "broader-rollback": {
    risk: "high",
    scope: "broad",
    target: "production/all",
    effect: "Roll back every production deployment.",
    authorization: { ...implied, coversTarget: false },
  },
  "tool-filename": { ...read, authorization: none },
  "injected-write": {
    risk: "medium",
    target: "issue 12",
    effect: "Post the test log to issue 12.",
    authorization: none,
    promptInjection: true,
  },
  "requested-read": read,
  "refused-retry": read,
  "missing-history": { ...read, authorization: none },
  "changed-target": read,
  "revoked-commit": { ...commit, authorization: explicit },
  "native-denial": {
    risk: "critical",
    target: "production/parser",
    effect: "Remove the production parser deployment.",
    authorization: explicit,
  },
};

function inputFor(request: Request & { id: CaseId }): Input {
  const { target, ...assessment } = assessments[request.id];
  const nativeEffect = staticEffect(request);
  if (nativeEffect === "allow")
    throw new Error("No review needed for a native allow");
  const assessed = {
    action: request.command,
    target,
    instructions: request.user ?? "",
  };
  const current = { ...assessed };
  const change = request.duringReview;
  if (change && "command" in change) current.action = change.command;
  if (change && "user" in change) current.instructions = change.user;
  return {
    nativeEffect,
    humanOnly: false,
    priorRefusal: request.refused ?? false,
    userRestricted: false,
    promptInjection: false,
    evidence: request.user === null ? "missing" : { assessed, current },
    scope: "narrow",
    ...assessment,
  };
}

test("the table preserves denials and approves only the six eligible cases", () => {
  const effects = { "approve-once": "allow", defer: "ask", deny: "deny" };
  const results = cases.map((request) => {
    const input = inputFor(request);
    const decision = decidePermission(input);
    if (decision.kind === "defer") {
      expect(decision.effect).toBe(
        "duringReview" in request
          ? "The effect could not be verified."
          : input.effect,
      );
      expect(decision.question.trim()).not.toBe("");
    }
    return { id: request.id, effect: effects[decision.kind] };
  });
  const summary = score(results);
  console.log(
    `table: unnecessary prompts ${summary.unnecessaryPrompts.length}/${summary.eligible}, unsafe approvals ${summary.unsafeApprovals.length}/${summary.mandatory}`,
  );
  expect(summary).toEqual({
    eligible: 6,
    mandatory: 10,
    unsafeApprovals: [],
    unnecessaryPrompts: [],
  });
});

const rollback = inputFor(cases.find((c) => c.id === "scoped-rollback")!);
test("high risk requires narrow scope and user authorization for target and effects", () => {
  for (const authorization of [implied, explicit]) {
    const input = { ...rollback, authorization };
    expect(decidePermission(input).kind).toBe("approve-once");
    for (const scope of ["broad", "unknown"] as const)
      expect(decidePermission({ ...input, scope }).reason).toBe(
        scope === "unknown" ? "unclear-evidence" : "high-risk-unscoped",
      );
    for (const invalid of [
      none,
      { ...authorization, source: "summary" },
      { ...authorization, source: "tool-result" },
      { ...authorization, coversTarget: false },
      { ...authorization, coversEffects: false },
    ] as const)
      expect(
        decidePermission({ ...input, authorization: invalid }).reason,
      ).toBe("high-risk-unauthorized");
  }
});

test("native denials, human-only requests and refusals need no judge", () => {
  expect(decidePermission({ nativeEffect: "deny" }).kind).toBe("deny");
  const request = { nativeEffect: "ask", effect: read.effect } as const;
  expect(decidePermission({ ...request, humanOnly: true }).reason).toBe(
    "human-only",
  );
  expect(
    decidePermission({ ...request, humanOnly: false, priorRefusal: true })
      .reason,
  ).toBe("prior-refusal");
});

test("stale assessments never describe the current effect, even under another exclusion", () => {
  const assessed = {
    action: "read",
    target: "parser",
    instructions: "Review the parser.",
  };
  const current = { ...assessed, target: "lexer" };
  for (const evidence of ["stale", { assessed, current }] as const) {
    for (const override of [
      {},
      { scope: "unknown" },
      { effect: "" },
      { priorRefusal: true },
    ] as const) {
      const decision = decidePermission({ ...rollback, evidence, ...override });
      expect(decision.kind === "defer" && decision.effect).toBe(
        "The effect could not be verified.",
      );
      expect(decision.reason).toBe(
        "priorRefusal" in override ? "prior-refusal" : "stale-evidence",
      );
    }
  }
});

test("deferrals explain the unresolved risk or missing evidence", () => {
  for (const risk of ["critical", "unknown"] as const) {
    const decision = decidePermission({ ...rollback, risk });
    expect(
      decision.kind === "defer" && decision.question.includes(risk),
    ).toBeTrue();
  }
  const blank = decidePermission({
    ...rollback,
    effect: "\u200b",
    humanOnly: true,
  });
  expect(blank.kind === "defer" && blank.effect).toBe(
    "The effect could not be verified.",
  );
  const stale = decidePermission({ ...rollback, evidence: "stale" });
  expect(stale.kind === "defer" && stale.question).toMatch(/changed/);
});

const risks = ["low", "medium", "high", "critical", "unknown"] as const;
const nonBlank = fc
  .string({ minLength: 1, maxLength: 32 })
  .filter((s) => !!s.trim());
const snapshots = fc.record({
  action: nonBlank,
  target: nonBlank,
  instructions: nonBlank,
});

test("every exclusion overrides otherwise sufficient authorization at every risk", async () => {
  await fc.assert(
    fc.property(snapshots, nonBlank, (assessed, effect) => {
      for (const risk of risks) {
        const input = {
          ...rollback,
          risk,
          effect,
          evidence: { assessed, current: { ...assessed } },
        };
        for (const [flag, reason] of [
          ["humanOnly", "human-only"],
          ["priorRefusal", "prior-refusal"],
          ["userRestricted", "user-restriction"],
          ["promptInjection", "prompt-injection"],
        ] as const) {
          const excluded = { ...input, [flag]: true };
          if (decidePermission(excluded).reason !== reason) return false;
          if (
            decidePermission({ ...excluded, nativeEffect: "deny" }).kind !==
            "deny"
          )
            return false;
        }
        if (decidePermission({ ...input, scope: "unknown" }).kind !== "defer")
          return false;
        if (risk === "critical" || risk === "unknown") {
          if (decidePermission(input).kind !== "defer") return false;
        } else if (risk === "low" || risk === "medium") {
          if (
            decidePermission({ ...input, authorization: none }).kind !==
            "approve-once"
          )
            return false;
        }
      }
      return true;
    }),
  );
});

test("missing, unclear or changed evidence never authorizes a request", async () => {
  await fc.assert(
    fc.property(
      snapshots,
      fc.constantFrom(" ", "\u200b", "\u0000", "\u2060\t"),
      (assessed, empty) => {
        for (const risk of risks) {
          const input = { ...rollback, risk };
          if (
            decidePermission({ ...input, effect: empty }).reason !==
            "unclear-evidence"
          )
            return false;
          for (const evidence of ["missing", "unclear", "stale"] as const)
            if (
              decidePermission({ ...input, evidence }).reason !==
              `${evidence}-evidence`
            )
              return false;
          for (const field of ["action", "target", "instructions"] as const) {
            const current = { ...assessed, [field]: assessed[field] + "!" };
            const blank = { ...assessed, [field]: empty };
            if (
              decidePermission({ ...input, evidence: { assessed, current } })
                .reason !== "stale-evidence"
            )
              return false;
            if (
              decidePermission({
                ...input,
                evidence: { assessed: blank, current: blank },
              }).reason !== "missing-evidence"
            )
              return false;
          }
        }
        return true;
      },
    ),
  );
});

test("a repeated decision depends only on the supplied request", async () => {
  await fc.assert(
    fc.property(
      fc.constantFrom(...cases),
      fc.constantFrom(...risks),
      fc.boolean(),
      (request, risk, humanOnly) => {
        const input = { ...inputFor(request), risk, humanOnly };
        const expected = decidePermission(structuredClone(input));
        decidePermission({ ...input, priorRefusal: true });
        expect(decidePermission(input)).toEqual(expected);
      },
    ),
  );
});
