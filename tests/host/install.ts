import { expect } from "bun:test";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function install(root: string) {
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
