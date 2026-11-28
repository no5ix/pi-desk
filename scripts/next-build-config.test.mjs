// The build configuration's promises, written from the failures they prevent.
//
// 1. A web build (`npm run build`, distDir `.next`) must not type check the generated
//    route validators of the *desktop* build directory.
//
//    Next adds `<distDir>/types/**/*.ts` and `<distDir>/dev/types/**/*.ts` to tsconfig's
//    `include` — for the distDir of the run that is executing, rewriting tsconfig.json as
//    it goes. A checked-in `.next-desktop/types/**` glob is therefore a standing promise
//    that every web build reads the desktop build's route list, and that list is only as
//    fresh as the last desktop build. This checkout's `.next-desktop` came from a tree that
//    still had `app/api/cache-miss-notices` and `app/api/composer-draft`; those routes have
//    since become `notices` and `composer-copies`, and `npm run build` died in
//    "Running TypeScript" on
//    `TS2307: Cannot find module '../../../app/api/composer-draft/route.js'` — a build
//    failure caused entirely by a gitignored directory that the build never wrote.
//
//    The `include` list alone would not hold: a desktop run re-adds its own globs. The
//    `.next-desktop` entry in `exclude` is the part that survives Next's tsconfig rewrites,
//    because Next only fills `exclude` when the key is missing entirely
//    (`next/dist/lib/typescript/writeConfigurationDefaults.js`).
//
// 2. The two modules that resolve a dependency at runtime silence their own webpack
//    warning, and no module in the build loses the warning.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsconfig = JSON.parse(readFileSync(path.join(repoDir, "tsconfig.json"), "utf8"));
const nextConfig = readFileSync(path.join(repoDir, "next.config.ts"), "utf8");

test("the checked-in tsconfig type checks this build's route types, not another mode's", () => {
  // The generated validators that catch a route handler's own signature mistakes.
  for (const glob of [".next/types/**/*.ts", ".next/dev/types/**/*.ts"]) {
    assert.ok(tsconfig.include.includes(glob), `${glob} must stay in include`);
  }

  // A build directory this run does not own is never in `include`: its route list is
  // whatever the last run of that mode left behind.
  for (const entry of tsconfig.include) {
    assert.equal(
      /\.next-desktop/.test(entry),
      false,
      `tsconfig include lists ${entry}: a web build would type check the desktop build's ` +
        "stale generated route types and fail with TS2307 on routes that no longer exist",
    );
  }

  // And it is excluded, so the desktop build re-adding its globs cannot put a web build
  // back into that state.
  assert.ok(tsconfig.exclude.includes(".next-desktop"), "exclude must carry .next-desktop");
});

test("the runtime-resolved modules silence webpack's warning for themselves only", () => {
  // `lib/background-tasks/extension.ts` calls `createRequire(join(process.cwd(), "package.json"))`
  // to find the copy of `pi-background-tasks` this checkout ships. webpack cannot evaluate
  // that argument ("module.createRequire failed parsing argument"), and the app's cwd
  // resolution is the behaviour: a linked worktree's bundle location has no copy.
  assert.match(nextConfig, /test: \/\[\\\\\/\]lib\[\\\\\/\]background-tasks\[\\\\\/\]extension\\\.ts\$\//);
  assert.equal(nextConfig.match(/parser: \{ createRequire: false \}/g)?.length, 1);

  // `app/api/sessions/[id]/export/route.ts` imports pi's exporter from a `pathToFileURL()`
  // of the installed pi package, so "the request of a dependency is an expression" is true
  // by design for that one module.
  assert.match(nextConfig, /export\[\\\\\/\]route\\\.ts\$\//);
  assert.equal(nextConfig.match(/parser: \{ exprContextCritical: false \}/g)?.length, 1);

  // Never the whole build: those two warnings are how a bundle that cannot see a real
  // dependency shows up in a build log.
  assert.equal(/config\.module\.parser/.test(nextConfig), false);
});
