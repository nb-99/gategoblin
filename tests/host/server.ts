import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

export function project(
  root: string,
  endpoint: string | { webSocket: string },
  result: string,
  ...plugins: string[]
) {
  const socket = typeof endpoint !== "string";
  const baseURL = socket ? endpoint.webSocket : endpoint;
  // V2 loads machine policy even with project discovery disabled.
  const managed =
    process.platform === "darwin"
      ? [
          "/Library/Application Support/opencode",
          "/Library/Managed Preferences/ai.opencode.managed.plist",
          `/Library/Managed Preferences/${userInfo().username}/ai.opencode.managed.plist`,
        ]
      : ["/etc/opencode"];
  if (managed.some(existsSync))
    throw new Error("Host test requires an unmanaged OpenCode installation");

  const cwd = join(root, "project");
  const config = join(root, "config", "opencode");
  mkdirSync(cwd);
  mkdirSync(config, { recursive: true });
  const file = join(cwd, "sample.txt");
  writeFileSync(file, result);
  writeFileSync(
    join(config, "opencode.json"),
    JSON.stringify({
      update: "disable",
      share: "disabled",
      snapshots: false,
      automations: false,
      websearch: false,
      plugins: [
        "-opencode.provider.ollama",
        "-opencode.provider.lmstudio",
        "-opencode.provider.vllm",
        ...plugins,
      ],
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "fixture", effect: "allow" },
      ],
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "sample.txt", effect: "allow" },
        { action: "read", resource: "record-*.txt", effect: "allow" },
        { action: "read", resource: "corrected.txt", effect: "ask" },
        { action: "glob", resource: "record-*.txt", effect: "allow" },
        { action: "grep", resource: "number .+", effect: "allow" },
        { action: "grep", resource: "item*", effect: "allow" },
        { action: "lookup", resource: "*", effect: "allow" },
      ],
      model: "fixture/chat",
      providers: {
        fixture: {
          package: socket
            ? "@opencode/ai/providers/openai"
            : "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL,
            apiKey: "local-fixture",
            ...(socket && { transport: "websocket" }),
          },
          models: {
            chat: {
              modelID: socket ? "gpt-5.2" : "chat",
              capabilities: {
                tools: true,
                input: ["text", "image", "pdf"],
                output: ["text"],
              },
              limit: { context: 64000, output: 1024 },
            },
          },
        },
      },
    }),
  );
  return {
    cwd,
    env: {
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_FILEWATCHER_DISABLE: "1",
      OPENCODE_DISABLE_FFF: "1",
    },
  };
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function* sessionEvents(response: Response) {
  let buffer = "";
  for await (const chunk of response.body!.pipeThrough(
    new TextDecoderStream(),
  )) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const event: unknown = JSON.parse(line.slice(6));
      if (record(event)) yield event;
    }
  }
}

type Api = (
  path: string,
  body?: object,
  deadline?: AbortSignal,
) => Promise<unknown>;

export async function createSession(
  api: Api,
  {
    title = "Fixture",
    parent,
  }: { title?: string | null; parent?: string } = {},
) {
  const parentID = parent?.slice("session/".length);
  const created = await api("session", {
    title: title ?? undefined,
    parentID,
    model: { providerID: "fixture", id: "chat" },
  });
  if (
    !record(created) ||
    !record(created.data) ||
    typeof created.data.id !== "string"
  )
    throw new Error("Session missing");
  if (parent && created.data.parentID !== parentID)
    throw new Error("Unexpected session parent");
  return `session/${created.data.id}`;
}

export const OPENCODE_VERSION = "2.6.7";

export async function withServer<T>(
  options: ReturnType<typeof project>,
  run: (api: Api, pid: number, events: () => Promise<Response>) => Promise<T>,
) {
  const host = process.env.OPENCODE_TEST_HOST;
  if (!host) throw new Error("Run the host tests in nix develop");
  const password = crypto.randomUUID();
  const child = Bun.spawn(
    [host, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: options.cwd,
      env: { ...options.env, OPENCODE_PASSWORD: password },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const signal = AbortSignal.timeout(20000);
  const kill = () => child.kill("SIGKILL");
  signal.addEventListener("abort", kill);
  let result: T;
  try {
    let line = "";
    for await (const chunk of child.stdout) {
      line += new TextDecoder().decode(chunk);
      if (line.includes("\n")) break;
    }
    const ready: unknown = JSON.parse(line.split("\n")[0] || "null");
    if (
      !record(ready) ||
      typeof ready.url !== "string" ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.url)
    )
      throw new Error("Host not ready");
    const url = ready.url;
    const request = async (
      path: string,
      body?: object,
      deadline?: AbortSignal,
    ) => {
      const response = await fetch(`${url}/api/${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Basic ${btoa(`opencode:${password}`)}`,
          "content-type": "application/json",
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: deadline ? AbortSignal.any([signal, deadline]) : signal,
        proxy: false,
        redirect: "error",
      });
      if (!response.ok) throw new Error(`Host API failed: ${response.status}`);
      return response;
    };
    const api: Api = async (path, body, deadline) => {
      const response = await request(path, body, deadline);
      if (response.status !== 204) return (await response.json()) as unknown;
      return undefined;
    };
    const info = await api("info");
    if (!record(info) || info.version !== OPENCODE_VERSION)
      throw new Error(`Expected OpenCode ${OPENCODE_VERSION}`);
    if (
      info.pid !== child.pid ||
      !record(info.paths) ||
      info.paths.tmp !== join(options.env.TMPDIR, "opencode")
    )
      throw new Error("Expected the private server and temporary directory");
    result = await run(api, child.pid, () => request("event"));
  } finally {
    signal.removeEventListener("abort", kill);
    const fallback = setTimeout(kill, 3000);
    // Closing the stdio lease asks the server to shut down gracefully.
    try {
      await child.stdin.end();
    } finally {
      await child.exited;
      clearTimeout(fallback);
    }
  }
  if (child.exitCode !== 0) throw new Error("OpenCode did not stop cleanly");
  return result;
}

export function scannerPid(server: number) {
  const result = Bun.spawnSync([
    "pgrep",
    "-P",
    String(server),
    "-f",
    "gategoblin-scanner$",
  ]);
  if (result.exitCode !== 0)
    throw new Error("Scanner helper process did not start");
  const pid = result.stdout.toString().trim();
  if (!/^[1-9]\d*$/.test(pid))
    throw new Error(`Unexpected scanner PID: ${pid}`);
  return Number(pid);
}

export function assertScannerStopped(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (record(error) && error.code === "ESRCH") return;
    throw error;
  }
  throw new Error("Scanner survived plugin unload");
}
