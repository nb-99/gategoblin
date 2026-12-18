import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { createSqliteHistoryStore } from "../src/adapters/diagnostics/sqlite-history.ts";
import { jsonSnapshot } from "../src/adapters/opencode/tool-json.ts";
import {
  registerToolScreening,
  screenBlocks,
} from "../src/adapters/opencode/tools.ts";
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
      const result =
        sample.surface === "tool-arguments"
          ? await scanner.screenArguments(sample.chunks)
          : sample.surface === "tool-result" || sample.surface === "tool-error"
            ? await screenBlocks(scanner, sample.chunks)
            : await scanner.screen("content", sample.chunks);
      if (sample.expected === "withhold")
        expect(events.at(-1)?.outcome).toBe("withheld");
      expect(
        matchesExpected(
          sample,
          "fields" in result
            ? { kind: "delivered", text: result.fields.join("") }
            : "text" in result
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

test("tool snapshots preserve nested JSON and distinguish literal escapes from line breaks", async () => {
  await fc.assert(
    fc.property(fc.string(), fc.string(), (key, text) => {
      const value = `${text}\\n\r\n${text}`;
      const input = { [key]: [null, -0, true, { ["__proto__"]: value }] };
      const snapshot = jsonSnapshot(input);
      return (
        !!snapshot &&
        isDeepStrictEqual(snapshot.value, input) &&
        snapshot.fields.includes(value) &&
        (!key || snapshot.fields.includes(key)) &&
        snapshot.fields[0]!.includes("\\\\n\n")
      );
    }),
  );
});

test("tool snapshots bound repeated values, distinct fields and serialized bytes", () => {
  expect(jsonSnapshot(Array(65_536).fill(0))).toBeUndefined();
  expect(jsonSnapshot({ when: new Date() })).toBeUndefined();
  const ids = Array.from({ length: 96 }, (_, i) => `id-${i}`);
  expect(jsonSnapshot([...ids, "", ids[0]])).toBeDefined();
  expect(jsonSnapshot([...ids, "extra"])).toBeUndefined();
  // The quoted value consumes four bytes; LF and decoded text consume three.
  expect(jsonSnapshot("é", 7)).toBeDefined();
  expect(jsonSnapshot("é", 6)).toBeUndefined();
});

test("only direct calls with an unchanged, validation-only schema reach execution", async () => {
  type Tool = Parameters<typeof registerToolScreening>[0];
  let before: (event: unknown) => Promise<void>;
  const tool = {
    hook(name: string, callback: typeof before) {
      if (name === "execute.before") before = callback;
    },
  };
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  try {
    await registerToolScreening(tool as Tool, scanner, () =>
      Promise.resolve(true),
    );
    // Minimal OpenCode 2.5.0 hook events. The installed read control checks
    // the actual host representation without enabling Code Mode.
    function definition(field: object = {}) {
      return {
        name: "read",
        input: {
          "~effect/Schema/Schema": "~effect/Schema/Schema",
          ast: {
            _tag: "Objects",
            indexSignatures: [],
            propertySignatures: [
              { name: "path", type: { _tag: "String", ...field } },
            ],
          },
        },
      };
    }
    const direct = {
      tool: "read",
      codemode: false,
      info: definition(),
      input: { path: "sample.txt" },
    };
    let executions = 0;
    async function call(event: unknown) {
      await before(event);
      executions++;
    }
    for (const change of [
      {
        info: {
          name: "read",
          input: {
            type: "object",
            properties: { path: { type: "string" } },
            oneOf: [{ type: "object" }],
          },
        },
      },
      {
        info: {
          name: "read",
          input: {
            type: "object",
            properties: { path: { type: "string", $ref: "#/$defs/path" } },
          },
        },
      },
      { info: definition({ encoding: [{ transformation: {} }] }) },
      { info: definition({ context: { constructorDefault: {} } }) },
      {
        info: {
          name: "read",
          get input() {
            throw new Error(fixture);
          },
        },
      },
    ]) {
      const failure = await call({ ...direct, ...change }).catch(
        (error: unknown) => error,
      );
      expect(
        failure instanceof Error &&
          failure.message ===
            "GateGoblin cannot verify this tool's input schema.",
      ).toBeTrue();
    }
    for (const [change, message] of [
      [{ codemode: true }, "Use a direct tool call instead of Code Mode."],
      [{ tool: "write" }, "Use the registered tool name and definition."],
      [{ info: undefined }, "Use the registered tool name and definition."],
      [
        { input: { path: "sample.txt", dryRun: true } },
        "Use a tool that declares all requested arguments. Do not drop safety options.",
      ],
    ] as const) {
      const failure = await call({ ...direct, ...change }).catch(
        (error: unknown) => error,
      );
      expect(
        failure instanceof Error && failure.message === message,
      ).toBeTrue();
    }
    expect(executions).toBe(0);
    expect(diagnostics.snapshot()).toHaveLength(0);
    await call(direct);
    expect(executions).toBe(1);
  } finally {
    await scanner.close();
  }
});

test("large multiline tool arguments survive one scan attempt without losing context", async () => {
  const diagnostics = createDiagnostics();
  const scanner = createScanner({ binary, diagnostics });
  const line =
    "  env:\n    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}\n    OPENAI_API_KEY: placeholder\n    NODE_ENV: production\n    LOG_LEVEL: info\n";
  const content = line.repeat(Math.floor((2 * 1024 * 1024) / line.length));
  try {
    const input = { path: "ci.yml", content };
    const clean = jsonSnapshot(input)!;
    input.content = "changed";
    expect((await scanner.screenArguments(clean.fields)).kind).toBe("clean");
    expect(clean.value.content === content).toBeTrue();
    expect(diagnostics.snapshot().at(-1)?.attempts).toBe(1);
    const marked = jsonSnapshot({
      path: "ci.yml",
      content: `${content}token = ${fixture}\n`,
    })!;
    expect((await scanner.screenArguments(marked.fields)).kind).toBe(
      "withheld",
    );
    const rows = Array.from({ length: 10000 }, () => ({
      GITHUB_TOKEN: "ghp_example_placeholder",
      AWS_SECRET_ACCESS_KEY: "placeholder",
    }));
    const batch = jsonSnapshot({ rows })!;
    expect((await scanner.screenArguments(batch.fields)).kind).toBe("clean");
    expect(diagnostics.snapshot().at(-1)?.attempts).toBe(1);
  } finally {
    await scanner.close();
  }
}, 30000);

test("tool blocks protect every marker split and both ways clients join text", async () => {
  const scanner = createScanner({ binary, diagnostics: createDiagnostics() });
  try {
    for (const marker of [fixture, other]) {
      for (let i = 1; i < marker.length; i++) {
        const result = await screenBlocks(scanner, [
          `café: ${marker.slice(0, i)}`,
          "",
          `${marker.slice(i)}; done`,
        ]);
        expect(
          result.kind === "redacted" &&
            result.fields.length === 1 &&
            result.fields[0] === "café: [REDACTED]; done",
        ).toBeTrue();
      }
    }
    expect((await screenBlocks(scanner, multiline.split("\n"))).kind).toBe(
      "failed",
    );
    const adjacent = await screenBlocks(scanner, [fixture, "tail"]);
    expect(
      adjacent.kind === "redacted" &&
        adjacent.fields.join("") === "[REDACTED]tail",
    ).toBeTrue();
    const inconsistent = await screenBlocks(scanner, [
      `${fixture} ${other.slice(0, 2)}`,
      other.slice(2),
    ]);
    expect(inconsistent.kind).toBe("failed");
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
