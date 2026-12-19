import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { registerRequestScreening } from "../../src/adapters/opencode/requests.ts";
import { createScanner } from "../../src/adapters/scanner/service.ts";
import { startHelper } from "../../src/adapters/scanner/transport.ts";
import { syntheticMarkers } from "../screening-corpus.ts";
import { median, repetitions, warmups } from "./benchmark.ts";
import { executable, versions } from "./cli.ts";

const KiB = 1024;
export const sizes = {
  plain: 512 * KiB,
  blocks: 512 * KiB,
  json: 3072,
  nested: 256 * KiB,
  history: 810,
  burst: 3072,
};
export type Shape = keyof typeof sizes;
export type Route = "http" | "ws";
const probe = "short scan";
const output = process.env.REQUEST_RESULTS;

function report(row: Record<string, string | number | null>) {
  console.log(...Object.values(row).map((value) => value ?? "-"));
  if (output) appendFileSync(output, JSON.stringify(row) + "\n");
}

// Each case runs in its own client with one live child. Read its high-water
// mark after the last trial, before closing the scanner.
function helperPeakMiB() {
  if (process.platform !== "linux") return null;
  try {
    const child = readFileSync(
      `/proc/self/task/${process.pid}/children`,
      "utf8",
    ).trim();
    if (!/^\d+$/.test(child)) return null;
    const status = readFileSync(`/proc/${child}/status`, "utf8");
    const peak = /^VmHWM:\s+(\d+) kB$/m.exec(status);
    return peak ? Number((Number(peak[1]) / KiB).toFixed(1)) : null;
  } catch {
    // Some kernels omit the per-task children file.
    return null;
  }
}

// Vary only the ASCII filler length, row count or number of complete reads. Put
// the marker in a separate instruction so large unchanged fields recur.
function payload(route: Route, shape: Shape, size: number, token: string) {
  const messages: object[] = [
    { role: "user", content: `Review ${token}; café` },
  ];
  function read(i: number, output: string, detail?: string) {
    const id = `call_${i}`;
    const args = JSON.stringify({ path: `src/report-${i}.ts`, detail });
    if (route === "http") {
      messages.push(
        {
          role: "assistant",
          tool_calls: [
            {
              type: "function",
              id,
              function: { name: "read", arguments: args },
            },
          ],
        },
        { role: "tool", tool_call_id: id, content: output },
      );
    } else {
      messages.push(
        { type: "function_call", call_id: id, name: "read", arguments: args },
        { type: "function_call_output", call_id: id, output },
      );
    }
  }
  const line = "Build completed. The report is available for review. ";
  const fill = line.repeat(Math.ceil(size / line.length)).slice(0, size);
  switch (shape) {
    case "plain":
      messages.push({ role: "user", content: fill });
      break;
    case "blocks": {
      const content = Array.from({ length: 8 }, (_, i) => ({
        type: route === "http" ? "text" : "output_text",
        text: `Part ${i}: ` + fill.slice((i * size) / 8, ((i + 1) * size) / 8),
      }));
      messages.push({ role: "assistant", content });
      break;
    }
    case "burst":
    case "json": {
      const row = { result: line.repeat(10), status: "ok" };
      read(1, JSON.stringify({ rows: Array<unknown>(size).fill(row) }));
      break;
    }
    case "nested":
      read(1, "ok", JSON.stringify({ note: fill }));
      break;
    case "history":
      for (let i = 0; i < size; i++)
        read(i, `Read ${i}: SELECT title FROM reports WHERE id = ${i};`);
      break;
  }
  return JSON.stringify(
    route === "http"
      ? { model: "chat", messages }
      : { type: "response.create", model: "chat", input: messages },
  );
}

export async function measure(
  route: Route,
  shape: Shape,
  mode: "clean" | "marked" | "full" | "limit" | { capacity: number },
) {
  const width = shape === "burst" ? 5 : 1;
  const hooks = new Map<string, (event: unknown) => Promise<void>>();
  let measureFields = false;
  let calls = 0,
    bytes = 0,
    reused = 0,
    reserved = 0,
    retries = 0,
    overloads = 0,
    failures = 0,
    delayed = 0;
  const scanner = createScanner({
    binary: executable("GATEGOBLIN_TEST_SCANNER"),
    diagnostics: {
      record(t) {
        if (t.attempts === 2) retries++;
        if (t.outcome === "overloaded") overloads++;
        else if (
          t.outcome !== "clean" &&
          t.outcome !== "redacted" &&
          t.outcome !== "field-limit"
        )
          failures++;
        if (t.fieldsScanned === 1 && t.largestBlockerMs >= 25) delayed++;
      },
    },
    launch(path) {
      const helper = startHelper(path);
      return {
        ...helper,
        async scan(input, reuse) {
          const reply = await helper.scan(input, reuse);
          if (input !== probe) {
            calls++;
            bytes += reply.bytes.length;
            if (measureFields && reuse && typeof input !== "string")
              for (const field of input)
                if (reuse.has(field)) reused += Buffer.byteLength(field);
          }
          return reply;
        },
      };
    },
  });
  try {
    if ((await scanner.screen("content", [probe])).kind !== "clean")
      throw new Error("Readiness failed");
    await registerRequestScreening(
      {
        hook(name: string, fn: (event: unknown) => Promise<void>) {
          hooks.set(name, fn);
        },
      } as Parameters<typeof registerRequestScreening>[0],
      {
        ...scanner,
        async screenRequestFields(fields, options) {
          // The same marked workload, with a fresh standalone scan of every
          // field, isolates reuse from changes in framing and allocation.
          const result = await scanner.screenRequestFields(
            fields,
            mode === "full" && options?.verify
              ? {
                  timeoutMs: options.timeoutMs!,
                  ...(options.signal && { signal: options.signal }),
                }
              : options,
          );
          if (measureFields && result.kind !== "failed")
            reserved += fields.reduce(
              (n, field) => n + Buffer.byteLength(field) + 1,
              -1,
            );
          return result;
        },
      },
    );
    async function deliver(body: string, expected: string) {
      let actual: string;
      if (route === "ws") {
        const event = { frame: body };
        try {
          await hooks.get("experimental.ws.send")!(event);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("GateGoblin could not verify")
          )
            return false;
          throw error;
        }
        actual = event.frame;
      } else {
        const event: { request: Request; response?: Response } = {
          request: new Request("http://127.0.0.1/v1/chat/completions", {
            method: "POST",
            body,
            headers: { "content-type": "application/json" },
          }),
        };
        await hooks.get("http.request")!(event);
        if (event.response) return false;
        actual = await event.request.text();
      }
      if (actual !== expected) throw new Error("Incorrect delivery");
      return true;
    }
    if (mode === "limit") {
      // Search the monotone size series, including concurrent admission. A
      // timeout or helper error is not a size boundary.
      let low = 0,
        high =
          shape === "history"
            ? 2048
            : shape === "json" || shape === "burst"
              ? 8192
              : 4 * 1024 * KiB;
      async function fits(size: number) {
        const wire = payload(route, shape, size, "control");
        const results = await Promise.all(
          Array.from({ length: width }, () => deliver(wire, wire)),
        );
        if (retries || failures)
          throw new Error("Scanner error in capacity probe");
        return results.every(Boolean);
      }
      if (!(await fits(low)) || (await fits(high)))
        throw new Error("Unbracketed capacity");
      while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2);
        if (await fits(mid)) low = mid;
        else high = mid;
      }
      report({
        route,
        shape,
        mode: "limit",
        max_units: low,
        max_wire_B: Buffer.byteLength(payload(route, shape, low, "control")),
      });
      return;
    }
    const size = sizes[shape];
    function workload(units: number, marked: boolean) {
      const body = payload(
        route,
        shape,
        units,
        marked ? syntheticMarkers[0] : "control",
      );
      const expected = marked
        ? payload(route, shape, units, "[REDACTED]")
        : body;
      return { body, expected };
    }
    // Run all untimed checks for one shape on the same ready helper.
    if (typeof mode === "object") {
      measureFields = true;
      async function trial(units: number, marked: boolean) {
        const { body, expected } = workload(units, marked);
        calls = bytes = reserved = reused = 0;
        const results = await Promise.all(
          Array.from({ length: width }, () => deliver(body, expected)),
        );
        if (!results.every(Boolean) || retries || failures)
          throw new Error(
            `Incomplete ${route} ${shape} delivery at ${units} units`,
          );
        return {
          wire: Buffer.byteLength(body),
          calls,
          bytes,
          reserved,
          reused,
        };
      }
      return {
        clean: await trial(size, false),
        marked: await trial(size, true),
        largest: await trial(mode.capacity, false),
      };
    }
    const { body, expected } = workload(size, mode !== "clean");
    const times: number[] = [];
    const shortTimes: number[] = [];
    const lateStarts: number[] = [];
    let refused = 0;
    let expectedMissing = 0;
    for (let i = -warmups; i < repetitions; i++) {
      // Each trial submits identical bytes. Size fields only in the last
      // warmup to avoid timing an extra traversal of every request view.
      measureFields = i === -1;
      if (i === 0) calls = bytes = retries = delayed = refused = 0;
      const start = performance.now();
      const before = overloads;
      const short = Bun.sleep(1).then(async () => {
        const submitted = performance.now();
        const reply = await scanner.screen("content", [probe]);
        if (i >= 0) {
          lateStarts.push(Math.max(0, submitted - start - 1));
          shortTimes.push(performance.now() - start);
        }
        return reply;
      });
      const results = await Promise.all(
        Array.from({ length: width }, () => deliver(body, expected)),
      );
      const elapsed = performance.now() - start;
      const reply = await short;
      if (reply.kind !== "clean" || reply.text !== probe)
        throw new Error("Short scan failed");
      const missing = results.filter((ok) => !ok).length;
      if (failures || missing !== overloads - before || missing === width)
        throw new Error("Unexpected delivery failure");
      if (measureFields) expectedMissing = missing;
      if (i >= 0 && missing !== expectedMissing)
        throw new Error("Inconsistent batch admission");
      refused += missing;
      if (i >= 0) times.push(elapsed);
    }
    const p95 = (values: number[]) =>
      Number(
        values
          .toSorted((a, b) => a - b)
          [Math.ceil(0.95 * repetitions) - 1]!.toFixed(2),
      );
    report({
      route,
      shape,
      mode,
      wire_B: Buffer.byteLength(body),
      width,
      median_ms: Number(median(times).toFixed(2)),
      p95_ms: p95(times),
      reserved_B: reserved,
      calls: calls / repetitions,
      helper_input_B: bytes / repetitions,
      Bun_peak_MiB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
      retries,
      refused,
      delayed,
      standalone_saved_B: reused,
      timer_lag_p95_ms: p95(lateStarts),
      short_wall_p95_ms: p95(shortTimes),
      helper_peak_MiB: helperPeakMiB(),
    });
    return;
  } finally {
    await scanner.close();
  }
}

if (import.meta.main && process.argv[2]) {
  await measure(
    process.argv[2] as Route,
    process.argv[3] as Shape,
    process.argv[4] as Parameters<typeof measure>[2],
  );
} else if (import.meta.main) {
  const metadata = {
    revision: process.env.REQUEST_REVISION,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model,
    bun: Bun.version,
    betterleaks: versions.betterleaks,
    warmups,
    repetitions,
  };
  console.log(metadata);
  if (output) writeFileSync(output, JSON.stringify(metadata) + "\n");
  console.log(
    "route shape mode wire_B width median_ms p95_ms reserved_B calls helper_input_B Bun_peak_MiB retries refused delayed standalone_saved_B timer_lag_p95_ms short_wall_p95_ms helper_peak_MiB",
  );
  console.log("route shape limit max_units max_wire_B");
  for (const shape of Object.keys(sizes))
    for (const route of ["http", "ws"])
      for (const mode of ["clean", "full", "marked", "limit"]) {
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-install",
            import.meta.path,
            route,
            shape,
            mode,
          ],
          { stdout: "inherit", stderr: "inherit" },
        );
        if (await child.exited)
          throw new Error(`Failed: ${route} ${shape} ${mode}`);
      }
}
