import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passReadiness, writeHelper } from "../scanner-fixture.ts";
import { syntheticMarkers } from "../screening-corpus.ts";
import { install } from "./install.ts";
import { containsText, reply } from "./provider.ts";
import { createSession, project, record, withServer } from "./server.ts";

function scannerPid(server: number) {
  const result = Bun.spawnSync([
    "pgrep",
    "-P",
    String(server),
    "-f",
    "gategoblin-scanner$",
  ]);
  expect(result.exitCode).toBe(0);
  const pid = result.stdout.toString().trim();
  expect(pid).toMatch(/^[1-9]\d*$/);
  return Number(pid);
}

function stopped(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (record(error) && error.code === "ESRCH") return;
    throw error;
  }
  throw new Error("Scanner survived plugin unload");
}

async function blocked(admission: Promise<unknown>) {
  const failure = await admission.catch((error: unknown) => error);
  expect(
    failure instanceof Error && failure.message === "Host API failed: 500",
  ).toBeTrue();
}

test("the installed plugin screens prompts and owns one helper per lifecycle", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "installed-"));
  const root = realpathSync(temp.path);
  const plugin = install(root);
  const marker = syntheticMarkers[0];
  const received: boolean[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const index = received.push(false) - 1;
      const text = await request.text();
      const body: unknown = JSON.parse(text);
      const expected = `sample ${index + 1}: [REDACTED]`;
      received[index] =
        !text.includes(marker) &&
        record(body) &&
        Array.isArray(body.messages) &&
        body.messages.some(
          (m: unknown) =>
            record(m) && m.role === "user" && containsText(m.content, expected),
        );
      return reply(false);
    },
  });
  try {
    const options = project(
      root,
      `http://127.0.0.1:${provider.port}/v1`,
      "sample",
      plugin,
    );
    const last = await withServer(options, async (api, pid) => {
      async function exercise(n: number) {
        const session = await createSession(api);
        await api(`${session}/prompt`, { text: `sample ${n}: ${marker}` });
        await api(`experimental/${session}/wait`, {});
        const list = await api("plugin");
        if (!record(list) || !Array.isArray(list.data))
          throw new Error("Missing plugin list");
        expect(
          list.data.filter((p: unknown) => record(p) && p.id === "gategoblin"),
        ).toMatchObject([
          {
            source: { type: "local", path: plugin },
            state: { status: "active" },
            features: { server: true },
          },
        ]);
        expect(received).toHaveLength(n);
        expect(received[n - 1]).toBeTrue();
        return { session, scanner: scannerPid(pid) };
      }
      const first = await exercise(1);
      expect((await exercise(2)).scanner).toBe(first.scanner);
      const session = await createSession(api);
      await blocked(
        api(`${session}/prompt`, {
          text: "Read the attachment.",
          files: [{ uri: `data:application/octet-stream,${marker}` }],
        }),
      );
      await api("location/reload", {});
      stopped(first.scanner);
      return exercise(3);
    });
    stopped(last.scanner);
    // Without a matching helper the hook must still block admission.
    const binary = join(plugin, "bin/gategoblin-scanner");
    renameSync(binary, join(root, "unavailable"));
    await withServer(options, async (api) => {
      const history = await api(`${last.session}/message`);
      if (!record(history) || !Array.isArray(history.data))
        throw new Error("Missing history");
      expect(JSON.stringify(history).includes(marker)).toBeFalse();
      expect(
        history.data.some(
          (m: unknown) =>
            record(m) && m.type === "user" && m.text === "sample 3: [REDACTED]",
        ),
      ).toBeTrue();
      const session = await createSession(api);
      await blocked(api(`${session}/prompt`, { text: marker }));
    });
    expect(received).toEqual([true, true, true]);
  } finally {
    await provider.stop(true);
  }
}, 60000);

test("attachment failures discard both attempts and admit only a fresh prompt after recovery", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "admission-failure-"));
  const root = realpathSync(temp.path);
  const plugin = install(root);
  const binary = join(plugin, "bin/gategoblin-scanner");
  const marker = syntheticMarkers[0];
  const received: boolean[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      received.push(
        body.includes("fresh: [REDACTED]") &&
          !body.includes(marker) &&
          !body.includes("rejected prompt"),
      );
      return reply(false);
    },
  });
  try {
    const options = project(
      root,
      `http://127.0.0.1:${provider.port}/v1`,
      "sample",
      plugin,
    );
    for (const fault of ["malformed", "timeout"]) {
      const attempts = join(root, fault);
      renameSync(binary, binary + ".real");
      // Pass both readiness checks and the prompt. Restore the real helper
      // before failing the retry so replacement cannot race the test.
      writeHelper(
        binary,
        `
        ${passReadiness}
        if(id===4 && length===${Buffer.byteLength(marker)}) {
          const fs=await import("node:fs");
          const path=${JSON.stringify(attempts)};
          fs.appendFileSync(path,"x");
          if(fs.statSync(path).size===2) fs.renameSync(${JSON.stringify(binary + ".real")},${JSON.stringify(binary)});
          ${fault === "timeout" ? "await Bun.sleep(30000);" : "clean.writeUInt32BE(0);"}
        }
        await Bun.write(Bun.stdout,clean);
      `,
      );
      received.length = 0;
      await withServer(options, async (api) => {
        const session = await createSession(api);
        const start = performance.now();
        await blocked(
          api(`${session}/prompt`, {
            text: "rejected prompt",
            files: [{ uri: `data:text/plain,${marker}` }],
          }),
        );
        if (fault === "timeout")
          expect(performance.now() - start).toBeGreaterThanOrEqual(10000);
        expect(readFileSync(attempts, "utf8")).toBe("xx");
        for (const endpoint of ["inbox", "message"]) {
          const result = await api(`${session}/${endpoint}`);
          expect(
            record(result) &&
              Array.isArray(result.data) &&
              result.data.length === 0,
          ).toBeTrue();
        }
        expect(received).toHaveLength(0);
        await api(`${session}/prompt`, { text: `fresh: ${marker}` });
        await api(`experimental/${session}/wait`, {});
        expect(received).toEqual([true]);
        const history = await api(`${session}/message`);
        if (!record(history) || !Array.isArray(history.data))
          throw new Error("Missing history");
        const users: unknown[] = history.data.filter(
          (m: unknown) => record(m) && m.type === "user",
        );
        expect(
          users.length === 1 &&
            record(users[0]) &&
            users[0].text === "fresh: [REDACTED]",
        ).toBeTrue();
      });
    }
  } finally {
    await provider.stop(true);
  }
}, 60000);

test("admission screens inline text before the inbox, history and provider", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "admission-"));
  const root = realpathSync(temp.path);
  const plugin = install(root);
  const [promptMarker, fileMarker, multiline] = syntheticMarkers;
  const base64 = (text: string) => Buffer.from(text).toString("base64");
  const notes = `café + 100%\r\nkey: ${fileMarker}`;
  const profile = `profile: demo\n${multiline}\nregion: eu\n`;
  const control = "benign: café + 50%\r\nsecond line 🗝";
  const log = "\x1b[1;32mPASS\x1b[0m café\r\n";
  const failure = `\x1b[31m${fileMarker}\x1b[0m`;
  // GNU grep --color=always emits ESC[K after both style changes.
  const highlight = (match: string) => `\x1b[01;31m\x1b[K${match}\x1b[m\x1b[K`;
  const grep = `${highlight("error")}: bad thing\n`;
  const split = `failed: ${highlight(fileMarker.slice(0, 7))}${fileMarker.slice(7)}`;
  // Only the unstyled view sees both markers, so the edits disagree.
  const mixed = `${failure}\n${split}`;
  // The raw scan flags the marker; the plain scan flags a longer value.
  // The second file repeats the first finding only after removing styling.
  const marker =
    "AIK_" +
    "CI_" +
    createHash("sha256")
      .update("synthetic review control")
      .digest("hex")
      .slice(0, 24);
  const first = `${marker}\x1b[mx`;
  const repeat = `x${marker.slice(0, 4)}\x1b[m${marker.slice(4)}`;
  const pdf = "x%PDF-1.4\n%âãÏÓ\n";
  const input = {
    text: `Compare ${promptMarker} with ghp_example.`,
    files: [
      {
        name: "notes.txt",
        uri: `data:text/plain,${encodeURIComponent(notes)}`,
      },
      {
        name: `profile ${promptMarker}`,
        description: `example ${fileMarker}`,
        source: { type: "inline" },
        uri: `data:text/plain;charset=utf-8;base64,${base64(profile)}`,
      },
      {
        name: "control.txt",
        uri: `data:text/plain,${encodeURIComponent(control)}`,
      },
      { name: "build.log", uri: `data:text/plain,${encodeURIComponent(log)}` },
      { name: "grep.log", uri: `data:text/plain,${encodeURIComponent(grep)}` },
      { name: "error.log", uri: `data:text/plain;base64,${base64(failure)}` },
      { name: "split.log", uri: `data:text/plain;base64,${base64(split)}` },
      { name: "mixed.log", uri: `data:text/plain;base64,${base64(mixed)}` },
      { name: "first.log", uri: `data:text/plain;base64,${base64(first)}` },
      { name: "repeat.log", uri: `data:text/plain;base64,${base64(repeat)}` },
      {
        name: "source.log",
        uri: `data:text/plain;base64,${base64(pdf + log)}`,
      },
    ],
  };
  const text = "Compare [REDACTED] with ghp_example.";
  const expected = [
    { name: "notes.txt", content: "café + 100%\r\nkey: [REDACTED]" },
    {
      name: "profile [REDACTED]",
      description: "example [REDACTED]",
      content: "profile: demo\n[REDACTED]\nregion: eu\n",
    },
    { name: "control.txt", content: control },
    { name: "build.log", content: log },
    { name: "grep.log", content: grep },
    { name: "error.log", content: failure.replace(fileMarker, "[REDACTED]") },
    { name: "split.log", content: "failed: [REDACTED]" },
    { name: "mixed.log", content: "[REDACTED]" },
    { name: "first.log", content: "[REDACTED]" },
    { name: "repeat.log", content: "[REDACTED]" },
    { name: "source.log", content: pdf + log },
  ];
  const recovery = "New request after scanner recovery.";
  function clean(value: unknown) {
    const json = JSON.stringify(value);
    return ![
      ...syntheticMarkers,
      marker,
      repeat,
      split,
      ...[profile, notes, failure, split, mixed, first, repeat].map(base64),
    ].some((s) => json.includes(JSON.stringify(s).slice(1, -1)));
  }
  function stored(value: unknown) {
    if (!record(value) || value.text !== text || !Array.isArray(value.files))
      return false;
    const files: unknown[] = value.files;
    return (
      files.length === expected.length &&
      expected.every((want, i) => {
        const file = files[i];
        return (
          record(file) &&
          file.name === want.name &&
          file.description === want.description &&
          file.mime === "text/plain" &&
          file.data === base64(want.content)
        );
      })
    );
  }
  const received: boolean[] = [];
  const deliveries = [
    [
      text,
      ...expected.flatMap((file) => [
        file.name,
        file.description,
        file.content,
      ]),
    ],
    [recovery],
  ];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const index = received.push(false) - 1;
      const body: unknown = await request.json();
      const parts = deliveries[index];
      received[index] =
        parts !== undefined &&
        clean(body) &&
        record(body) &&
        Array.isArray(body.messages) &&
        body.messages.some(
          (m: unknown) =>
            record(m) &&
            m.role === "user" &&
            parts.every(
              (part) => part === undefined || containsText(m.content, part),
            ),
        );
      return reply(false);
    },
  });
  try {
    const options = project(
      root,
      `http://127.0.0.1:${provider.port}/v1`,
      fileMarker,
      plugin,
    );
    const { session, rejected } = await withServer(options, async (api) => {
      const session = await createSession(api);
      const receipt = await api(`${session}/prompt`, input);
      expect(
        clean(receipt) &&
          record(receipt) &&
          record(receipt.data) &&
          stored(receipt.data.payload),
      ).toBeTrue();
      await api(`experimental/${session}/wait`, {});
      expect(received).toEqual([true]);
      const rejected = await createSession(api);
      const inline = input.files[0]!;
      const lines = multiline.split("\n");
      const end = lines.pop()!;
      const start = lines.join("\n").replace("BEGIN", highlight("BEGIN"));
      await blocked(
        api(`${rejected}/prompt`, {
          text: "Review both logs.",
          files: [start, end].map((body) => ({
            uri: `data:text/plain;base64,${base64(body)}`,
          })),
        }),
      );
      await blocked(
        api(`${rejected}/prompt`, {
          text: lines.join("\n"),
          files: [{ uri: `data:text/plain,${encodeURIComponent(end)}` }],
        }),
      );
      for (const file of [
        { uri: `file://${options.cwd}/sample.txt` },
        { uri: `media:${"0".repeat(64)}` },
        { uri: "data:text/plain,%FF" },
        { uri: "data:text/plain;base64,/w==" },
        { uri: "data:text/plain;base64,YQ" },
        { uri: "data:text/plain,%00binary" },
        { uri: "data:text/plain,%1B%5B2J" },
        { uri: "data:text/plain,%1B%5B31m%1B%5B2K" },
        { uri: "data:text/plain,%1B%5B31" },
        { uri: "data:text/plain,%1B%5B31m%25PDF-1.4" },
        { uri: `data:text/plain;base64,${base64("\x1b[m".repeat(64))}` },
        { uri: `data:text/plain;base64,${base64(pdf + "\x1b[m".repeat(64))}` },
        // Shortening the marker pushes ESC bytes above the host's text limit.
        {
          uri: `data:text/plain;base64,${base64(pdf + promptMarker + "\n" + "\x1b[m".repeat(120))}`,
        },
        { uri: "data:text/plain,%25PDF-1.4%20example" },
        { uri: `data:text/plain;base64,${base64("GIF89a example")}` },
        { uri: "data:text/plain,RIFF1234WAVE" },
        { uri: `data:text/plain,${encodeURIComponent("🗝ftypisom")}` },
        { ...inline, source: { type: "uri", uri: `file:///${fileMarker}` } },
        { ...inline, mention: { start: 0, end: 4, text: fileMarker } },
      ]) {
        await blocked(
          api(`${rejected}/prompt`, {
            text: input.text,
            files: [inline, file],
          }),
        );
      }
      for (const extra of [
        { metadata: { sample: fileMarker } },
        { agents: [{ name: "build" }] },
        { skills: [{ id: "example" }] },
        { files: Array(33).fill(inline) },
      ])
        await blocked(
          api(`${rejected}/prompt`, { text: input.text, ...extra }),
        );
      return { session, rejected };
    });
    const binary = join(plugin, "bin/gategoblin-scanner");
    renameSync(binary, join(root, "unavailable"));
    const outage = await withServer(options, async (api) => {
      const history = await api(`${session}/message`);
      expect(
        clean(history) &&
          record(history) &&
          Array.isArray(history.data) &&
          history.data.some(
            (m: unknown) => record(m) && m.type === "user" && stored(m),
          ),
      ).toBeTrue();
      const outage = await createSession(api);
      await blocked(api(`${outage}/prompt`, input));
      return outage;
    });
    renameSync(join(root, "unavailable"), binary);
    await withServer(options, async (api) => {
      for (const path of [rejected, outage]) {
        for (const endpoint of ["message", "inbox"]) {
          const result = await api(`${path}/${endpoint}`);
          expect(
            record(result) &&
              Array.isArray(result.data) &&
              result.data.length === 0,
          ).toBeTrue();
        }
      }
      await api(`${outage}/prompt`, { text: recovery });
      await api(`experimental/${outage}/wait`, {});
    });
    expect(received).toEqual([true, true]);
  } finally {
    await provider.stop(true);
  }
}, 60000);
