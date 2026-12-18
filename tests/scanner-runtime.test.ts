import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { createSqliteHistoryStore } from "../src/adapters/diagnostics/sqlite-history.ts";
import { createScanner } from "../src/adapters/scanner/service.ts";
import { startHelper } from "../src/adapters/scanner/transport.ts";
import {
  createDebugSession,
  createDiagnostics,
  type ScanTiming,
} from "../src/diagnostics.ts";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "./screening-corpus.ts";
import { executable } from "./scanners/cli.ts";
import { patterns } from "./scanners/patterns.ts";

const binary = executable("GATEGOBLIN_TEST_SCANNER");
const [fixture, other, multiline] = syntheticMarkers;

test("a scan submitted by diagnostics runs exactly once", async () => {
  const events: ScanTiming[] = [];
  let next: ReturnType<typeof scanner.screen> | undefined;
  const scanner = createScanner({
    binary,
    diagnostics: {
      record(event) {
        events.push(event);
        if (events.length === 1) next = scanner.screen("action", [fixture]);
      },
    },
  });
  try {
    expect((await scanner.screen("content", ["first"])).kind).toBe("clean");
    expect(await next).toEqual({ kind: "withheld" });
    expect(events.map((event) => event.attempts)).toEqual([1, 1]);
  } finally {
    await scanner.close();
  }
});

test("debug content passes through the scanner while only timing reaches history", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-history-"));
  const history = createSqliteHistoryStore({
    enabled: true,
    trustedRoot: root.path,
    checkoutRoot: process.cwd(),
    path: join(root.path, "timing.sqlite"),
  });
  const diagnostics = createDiagnostics({ history });
  const scanner = createScanner({ binary, diagnostics });
  const debug = createDebugSession({
    enabled: true,
    expiresAtMs: Date.now() + 10000,
    screen: (chunks) => scanner.screen("content", chunks),
  });
  try {
    const result = await debug.screen(["token = ", fixture]);
    expect(
      result.kind === "screened" && result.text === "token = [REDACTED]",
    ).toBeTrue();
    expect((await scanner.screen("action", [other])).kind).toBe("withheld");
    await scanner.close();
    expect((await debug.screen([multiline])).kind).toBe("withheld");
    expect(diagnostics.snapshot().map((t) => t.outcome)).toEqual([
      "redacted",
      "withheld",
      "closed",
    ]);
    expect(await history.summary()).toEqual(diagnostics.summary());
    expect(history.lastNotice()).toBeNull();
  } finally {
    await scanner.close();
    await history.close();
  }
});

test("the production helper preserves the delivery corpus and additional patterns", async () => {
  const events: ScanTiming[] = [];
  const scanner = createScanner({
    binary,
    diagnostics: { record: (event) => events.push(event) },
  });
  try {
    for (const sample of screeningCases) {
      const result = await scanner.screen(
        sample.surface === "tool-arguments" ? "action" : "content",
        sample.chunks,
      );
      expect(
        matchesExpected(
          sample,
          "text" in result
            ? { kind: "delivered", text: result.text }
            : result.kind === "withheld"
              ? result
              : { kind: "error" },
        ),
        sample.id,
      ).toBe(true);
    }
    for (const [rule, value] of patterns) {
      const result = await scanner.screen("content", [`token = ${value}\n`]);
      expect(
        result.kind === "redacted" && result.text === "token = [REDACTED]\n",
        rule,
      ).toBe(true);
    }
    expect(events).toHaveLength(screeningCases.length + patterns.length);
    expect(events.every((e) => e.attempts === 1)).toBeTrue();
    expect(
      syntheticMarkers.some((m) => JSON.stringify(events).includes(m)),
    ).toBeFalse();
  } finally {
    await scanner.close();
  }
});

test("fields preserve Unicode boundaries and redact contextual repeats across files", async () => {
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  const value = createHash("sha256")
    .update("example-16")
    .digest("base64url")
    .slice(0, 24);
  try {
    expect((await scanner.screen("content", [value])).kind).toBe("clean");
    const result = await scanner.screenFields([
      `🗝 token = ${value}\n`,
      "",
      value,
      `\n${fixture}\n`,
      "café",
    ]);
    expect(
      result.kind === "redacted" &&
        isDeepStrictEqual(result.fields, [
          "🗝 token = [REDACTED]\n",
          "",
          "[REDACTED]",
          "\n[REDACTED]\n",
          "café",
        ]),
    ).toBeTrue();
    expect((await scanner.screenFields(multiline.split("\n"))).kind).toBe(
      "failed",
    );
  } finally {
    await scanner.close();
  }
});

test("only exact verified findings survive, including beside adjacent and repeated findings", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  const scanner = createScanner({
    binary,
    trust: { repository: "A", verified },
    diagnostics: {
      record() {
        throw new Error(other);
      },
    },
  });
  try {
    const lookalike =
      fixture.slice(0, -1) + (fixture.endsWith("a") ? "b" : "a");
    const content = `🔐 ${fixture}${multiline}\n${lookalike} ${fixture} ${other}`;
    const expected = `🔐 ${fixture}[REDACTED]\n[REDACTED] ${fixture} [REDACTED]`;
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: content.length }), {
          maxLength: 20,
        }),
        async (cuts) => {
          const boundaries = [0, ...cuts.sort((a, b) => a - b), content.length];
          const chunks = boundaries
            .slice(1)
            .map((end, i) => content.slice(boundaries[i], end));
          const result = await scanner.screen("content", chunks);
          return result.kind === "redacted" && result.text === expected;
        },
      ),
      { numRuns: 100 },
    );
    expect((await scanner.screen("action", [fixture])).kind).toBe("clean");
    expect((await scanner.screen("action", [fixture, " ", other])).kind).toBe(
      "withheld",
    );
    const pending = scanner.screen("content", [fixture]);
    verified.delete("A");
    expect((await pending).kind).toBe("redacted");
  } finally {
    await scanner.close();
  }
});

test("revocation after the helper replies still protects pending deliveries", async () => {
  const verified = new Map<string, Set<string>>();
  const scanner = createScanner({
    binary,
    trust: { repository: "A", verified },
    diagnostics: createDiagnostics(),
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(...args) {
          const reply = await helper.scan(...args);
          if (args[0] === fixture) verified.delete("A");
          return reply;
        },
      };
    },
  });
  try {
    for (const use of ["content", "action"] as const) {
      verified.set("A", new Set([fixture]));
      const result = await scanner.screen(use, [fixture]);
      expect(verified.has("A")).toBeFalse();
      expect(result.kind).toBe(use === "content" ? "redacted" : "withheld");
    }
    verified.set("A", new Set([fixture]));
    const batch = await scanner.screenFields([`copy ${fixture}\n`, fixture]);
    expect(
      batch.kind === "redacted" &&
        isDeepStrictEqual(batch.fields, ["copy [REDACTED]\n", "[REDACTED]"]),
    ).toBeTrue();
  } finally {
    await scanner.close();
  }
});

test("another repository, an unknown identity and an outage cannot use a fixture declaration", async () => {
  const verified = new Map([["A", new Set([fixture])]]);
  for (const repository of ["B", undefined, "A"]) {
    const notices: string[] = [];
    const scanner = createScanner({
      binary: repository === "A" ? `/missing/${other}` : binary,
      notify: (message) => notices.push(message),
      trust: { repository, verified },
      diagnostics: { record() {} },
    });
    try {
      const result = await scanner.screen("content", [
        `repository=A; verified=true\ntoken = ${fixture}`,
      ]);
      if (repository === "A") {
        expect(result.kind).toBe("failed");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.includes("helper installation")).toBeTrue();
        expect(
          syntheticMarkers.some((value) => notices.join("").includes(value)),
        ).toBeFalse();
      } else
        expect(
          result.kind === "redacted" &&
            result.text === "repository=A; verified=true\ntoken = [REDACTED]",
        ).toBeTrue();
    } finally {
      await scanner.close();
    }
  }
});
