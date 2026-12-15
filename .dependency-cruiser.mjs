import { builtinModules } from "node:module";

// Dependency-cruiser resolves most node: imports to their bare names.
const nodeBuiltins = builtinModules.map(RegExp.escape).join("|");

export default {
  forbidden: [
    {
      name: "no-cycles",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "production-independent-of-tests",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^tests/", reachable: true },
    },
    {
      name: "protection-independent-of-review",
      severity: "error",
      from: { path: "^src/protection/" },
      to: { path: "^src/review/", reachable: true },
    },
    {
      name: "review-independent-of-protection",
      severity: "error",
      from: { path: "^src/review/" },
      to: { path: "^src/protection/", reachable: true },
    },
    {
      name: "core-independent-of-adapters",
      severity: "error",
      from: { path: "^src/(protection|review)/" },
      to: { path: "^src/adapters/", reachable: true },
    },
    {
      name: "core-independent-of-io",
      severity: "error",
      from: { path: "^src/(protection|review)/" },
      to: {
        path: `^(?:node:|bun:|(?:bun|${nodeBuiltins})$)`,
        reachable: true,
      },
    },
    {
      name: "opencode-sdk-only-in-adapter",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/adapters/opencode/" },
      to: { path: "(^|/)@opencode/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "^\\." },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
  },
};
