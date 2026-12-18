import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticMarkers } from "../screening-corpus.ts";
import { containsText, reply } from "./provider.ts";
import { createSession, project, record, withServer } from "./server.ts";

function install(root: string) {
  const output = join(root, "archive");
  const cwd = join(root, "consumer");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  const env = {
    PATH: process.env.PATH,
    GATEGOBLIN_TEST_SCANNER: process.env.GATEGOBLIN_TEST_SCANNER,
    HOME: root,
    npm_config_cache: join(root, "npm"),
  };
  const pack = Bun.spawnSync(["just", "pack", output], { env });
  if (!pack.success) throw new Error(pack.stderr.toString());
  const archives = readdirSync(output).filter((name) => name.endsWith(".tgz"));
  expect(archives).toHaveLength(1);
  const installed = Bun.spawnSync(
    [
      "npm",
      "install",
      "--offline",
      "--ignore-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      join(output, archives[0]!),
    ],
    { cwd, env },
  );
  if (!installed.success) throw new Error(installed.stderr.toString());
  const modules = join(cwd, "node_modules");
  expect(readdirSync(modules).filter((name) => !name.startsWith("."))).toEqual([
    "gategoblin",
  ]);
  const plugin = join(modules, "gategoblin");
  expect(realpathSync(plugin)).toBe(plugin);
  expect(
    readdirSync(plugin, { recursive: true, withFileTypes: true }).some(
      (entry) =>
        entry.isSymbolicLink() ||
        entry.name.endsWith(".ts") ||
        entry.name === "node_modules",
    ),
  ).toBeFalse();
  return plugin;
}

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
          files: [{ uri: `data:text/plain,${marker}` }],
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
