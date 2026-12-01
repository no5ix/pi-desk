/**
 * Check that node_modules matches package-lock.json for every direct
 * dependency. A stale install (a worktree created before an SDK bump, a branch
 * switch without `npm ci`) makes the suite fail for reasons that are not in the
 * code: after the pi SDK 1.3.0 bump, a node_modules still on 1.1.0 failed the
 * `enabled-models-runtime` tests, which pin 1.3 behaviour.
 *
 *   node scripts/check-installed-deps.mjs
 *
 * Runs before `npm test` (the `pretest` script). Exits 1 with the mismatches.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

/**
 * @param {{ pkg: object, lock: object, readInstalledVersion: (name: string) => string | null }} input
 * @returns {{ name: string, expected: string, installed: string | null }[]}
 */
export function findInstallMismatches({ pkg, lock, readInstalledVersion }) {
  const names = new Set(DEPENDENCY_FIELDS.flatMap((field) => Object.keys(pkg[field] ?? {})));
  const mismatches = [];
  for (const name of [...names].sort()) {
    const entry = lock.packages?.[`node_modules/${name}`];
    // Not in the lock (e.g. an optional dependency for another platform).
    if (!entry?.version) continue;
    const installed = readInstalledVersion(name);
    if (installed === entry.version) continue;
    if (installed === null && entry.optional) continue;
    mismatches.push({ name, expected: entry.version, installed });
  }
  return mismatches;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function main() {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const mismatches = findInstallMismatches({
    pkg: readJson(join(rootDir, "package.json")),
    lock: readJson(join(rootDir, "package-lock.json")),
    readInstalledVersion: (name) => {
      try {
        return readJson(join(rootDir, "node_modules", name, "package.json")).version ?? null;
      } catch {
        return null;
      }
    },
  });
  if (mismatches.length === 0) return;
  console.error("node_modules does not match package-lock.json:");
  for (const { name, expected, installed } of mismatches) {
    console.error(`  ${name}: lock ${expected}, installed ${installed ?? "(missing)"}`);
  }
  // The sentence is an instruction, and instructions get followed: the last time this printed, the
  // agent that read it ran `npm ci` in a checkout whose dev server and Pi SDK runtime were live, and
  // both lost their dependencies under them. So name the checkout, and name the command that stops
  // them first.
  console.error(`Run \`npm run ci:safe\` in ${process.cwd()} to reinstall from the lockfile: it stops this checkout's dev server and Pi SDK runtime, then replaces node_modules. Plain \`npm ci\` does none of that, so run it only with both stopped.`);
  process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
