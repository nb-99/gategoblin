import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchesExpected,
  screeningCases,
  syntheticMarkers,
} from "../screening-corpus.ts";
import {
  checkVersion,
  detector,
  observe,
  redactedText,
  redactor,
  report,
  scanners,
  versionCommand,
  type Environment,
} from "./cli.ts";

const [github, gitlab, key] = syntheticMarkers;
const rules = new Map([
  [github, "github-pat"],
  [gitlab, "gitlab-pat"],
  [key, "private-key"],
]);

// Each marker in this corpus has a unique rule and line range. Score column
// accuracy separately: a detector may identify a value but misplace its span.
export function coverage(input: string, found: ReturnType<typeof report>) {
  const expected = new Map<string, { first: number; last: number }>();
  for (const [marker, rule] of rules) {
    for (
      let at = input.indexOf(marker);
      at >= 0;
      at = input.indexOf(marker, at + marker.length)
    ) {
      const start = input.slice(0, at).split("\n").length;
      const end = start + marker.split("\n").length - 1;
      const id = `${rule}:${start}:${end}`;
      if (expected.has(id)) throw new Error("Ambiguous marker location");
      const first = at - input.lastIndexOf("\n", at);
      const last =
        start === end
          ? first + marker.length - 1
          : marker.length - marker.lastIndexOf("\n") - 1;
      expected.set(id, { first, last });
    }
  }
  const markers = expected.size;
  let shifted = 0;
  let extra = 0;
  for (const { rule, start, end, first, last } of found) {
    const id = `${rule}:${start}:${end}`;
    const span = expected.get(id);
    if (!span || (start === end && (last < span.first || first > span.last))) {
      extra++;
      continue;
    }
    if (span.first !== first || span.last !== last) shifted++;
    expected.delete(id);
  }
  return { markers, missed: expected.size, extra, shifted };
}

function delivery(
  sample: (typeof screeningCases)[number],
  flagged: boolean,
  text: string | undefined,
) {
  if (
    sample.surface === "tool-arguments" &&
    (flagged || text !== sample.chunks.join(""))
  ) {
    return matchesExpected(sample, { kind: "withheld" }) ? "exact" : "mismatch";
  }
  if (text === undefined) return "unsupported";
  return matchesExpected(sample, { kind: "delivered", text })
    ? "exact"
    : "mismatch";
}

export async function withObservers<T>(
  run: (options: Environment) => Promise<T>,
) {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-comparison-"));
  let connections = 0;
  const trap = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        connections++;
        socket.end();
      },
      data() {},
    },
  });
  const proxy = `http://127.0.0.1:${trap.port}`;
  const options = {
    cwd: root.path,
    env: {
      HOME: root.path,
      TMPDIR: root.path,
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
    },
  };
  try {
    // Exercise both observers without targeting an external service.
    for (const scheme of ["http", "https"]) {
      const before = connections;
      await observe(
        options,
        [
          process.execPath,
          "-e",
          `await fetch("${scheme}://127.0.0.1:1/", {signal: AbortSignal.timeout(1000)}).catch(()=>{})`,
        ],
        "",
        true,
      );
      if (connections === before) throw new Error("Inactive proxy observer");
    }
    connections = 0;
    const results = await run(options);
    if (connections) throw new Error("Scanner contacted proxy");
    return results;
  } finally {
    trap.stop(true);
  }
}

export async function compare() {
  return withObservers(async (options) => {
    const results = [];
    for (const scanner of scanners) {
      checkVersion(
        scanner,
        await observe(options, versionCommand(scanner), ""),
      );
      for (const sample of screeningCases) {
        const input = sample.chunks.join("");
        const found = report(
          scanner,
          await observe(options, detector(scanner), input),
        );
        const counts = coverage(input, found);
        const flagged = found.length > 0;
        const text =
          scanner === "betterleaks"
            ? redactedText(await observe(options, redactor(), input))
            : flagged
              ? undefined
              : input;
        results.push({
          scanner,
          id: sample.id,
          expected: sample.expected,
          ...counts,
          outcome: delivery(sample, flagged, text),
        });
      }
    }
    return results;
  });
}

if (import.meta.main) console.log(JSON.stringify(await compare()));
