import { expect } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cachedPlugins = new Map<string, Promise<string>>();
const templateRoots = new Set<string>();
let exitHookRegistered = false;

export function cleanupInstalledTemplates() {
  for (const root of templateRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  templateRoots.clear();
  cachedPlugins.clear();
}

async function runChecked(
  command: string[],
  options: { cwd?: string; env: Record<string, string | undefined> },
) {
  const proc = Bun.spawn(command, {
    ...options,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr || `${command.join(" ")} failed`);
}

async function createInstalledTemplate(scanner: string | undefined) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "gategoblin-installed-")),
  );
  try {
    const output = join(root, "archive");
    const npmCache = join(root, "npm");
    const cwd = join(root, "consumer");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "package.json"), '{"private":true}');
    const env = {
      PATH: process.env.PATH,
      GATEGOBLIN_TEST_SCANNER: scanner,
      HOME: root,
      npm_config_cache: npmCache,
    };
    await runChecked(["just", "pack", output], { env });
    const archives = readdirSync(output).filter((name) =>
      name.endsWith(".tgz"),
    );
    if (archives.length !== 1)
      throw new Error(`Expected one archive, found ${archives.length}`);
    await runChecked(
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
    rmSync(output, { recursive: true, force: true });
    rmSync(npmCache, { recursive: true, force: true });
    const modules = join(cwd, "node_modules");
    const entries = readdirSync(modules).filter(
      (name) => !name.startsWith("."),
    );
    if (entries.length !== 1 || entries[0] !== "gategoblin")
      throw new Error(`Unexpected installed packages: ${entries.join(", ")}`);
    const plugin = join(modules, "gategoblin");
    if (realpathSync(plugin) !== plugin)
      throw new Error("Installed plugin must not be a symlink");
    if (
      readdirSync(plugin, { recursive: true, withFileTypes: true }).some(
        (entry) =>
          entry.isSymbolicLink() ||
          entry.name.endsWith(".ts") ||
          entry.name === "node_modules",
      )
    )
      throw new Error("Installed plugin contains unexpected files or symlinks");
    templateRoots.add(root);
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", cleanupInstalledTemplates);
    }
    return plugin;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function buildInstalledTemplate(scanner: string | undefined) {
  const key = scanner ?? "";
  let pending = cachedPlugins.get(key);
  if (!pending) {
    pending = createInstalledTemplate(scanner).catch((error: unknown) => {
      cachedPlugins.delete(key);
      throw error;
    });
    cachedPlugins.set(key, pending);
  }
  return pending;
}

export async function install(root: string) {
  const template = await buildInstalledTemplate(
    process.env.GATEGOBLIN_TEST_SCANNER,
  );
  const cwd = join(root, "consumer");
  const modules = join(cwd, "node_modules");
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  const plugin = join(modules, "gategoblin");
  cpSync(template, plugin, { recursive: true, verbatimSymlinks: true });
  expect(realpathSync(plugin)).toBe(plugin);
  return plugin;
}
