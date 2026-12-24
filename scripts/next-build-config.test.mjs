import { scrubGitShimFromPath } from "./test-git.mjs";
scrubGitShimFromPath();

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
import { execFileSync } from "node:child_process";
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

test("an install tree that ci:safe leaves in the checkout is not part of the build", () => {
  // `npm run ci:safe` builds the new dependency tree in a staging copy of the source, a sibling named
  // `node_modules.staging-<stamp>`, and parks the old tree as `node_modules.trash-<stamp>`. A run that
  // is interrupted leaves the copy in place: this checkout carried a 5.3 GB one, a full copy of the
  // source, and `npm run build` died in "Running TypeScript".
  //
  // The copy is not inert, and size is the smaller half. `tsconfig.json` includes `**/*.ts`, the copy
  // contains `demo/types/pi-sdk-stubs.d.ts`, and that file's `declare module
  // "@earendil-works/pi-coding-agent"` is an *ambient* declaration: it is program-global, so every real
  // file in `app/` and `lib/` type checked against the demo's stubs. The report was 123 "has no exported
  // member 'ModelRuntime'"-style errors and 141 implicit-`any` parameters, in a tree that type checks
  // clean with the copy excluded. `exclude: ["node_modules"]` does not cover it: the entry names that
  // directory, not a sibling of it.
  const trees = [
    "node_modules.staging-20261201T194004-77398",
    "node_modules.trash-20261201T194004-77398",
  ];
  const matchesAnyExclude = (name) => tsconfig.exclude.some((entry) => {
    if (!entry.includes("*")) return entry === name;
    const pattern = entry.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
    return new RegExp(`^${pattern}$`).test(name);
  });
  for (const name of trees) {
    assert.ok(matchesAnyExclude(name), `tsconfig exclude must match ${name}: its source, and the demo's ` +
      "ambient `declare module` stubs for the pi packages, would otherwise be type checked as this build's own code");
    // The exclusion is a directory prefix, so everything under it is out: this is the exact file that
    // produced the 264 errors.
    assert.ok(matchesAnyExclude(name.split("/")[0]), `${name}'s directory itself is the excluded path`);
  }
  assert.ok(tsconfig.exclude.includes("node_modules"), "the real node_modules stays excluded");
  assert.ok(tsconfig.exclude.includes("demo"), "and the mock harness that owns the stubs stays excluded");

  // git: an ignored tree never enters `git status`, so it cannot be staged by accident and cannot
  // reach a commit.
  for (const name of trees) {
    const probe = `${name}/lib/rpc-manager.ts`;
    const listed = execFileSync("git", ["-C", repoDir, "check-ignore", "--verbose", "--", probe], { encoding: "utf8" });
    assert.match(listed, /\.gitignore/, `${probe} must be git-ignored (the rule is the build's, not the user's to remember)`);
  }

  // And out of the standalone trace, so a packaging run never copies a second `node_modules` into a
  // distributable payload. POSIX only, exactly like the rest of the list; the defence that holds
  // everywhere is scripts/prepare-desktop.mjs.
  for (const glob of ["node_modules.staging-*/**", "node_modules.trash-*/**"]) {
    assert.ok(nextConfig.includes(`"${glob}"`), `outputFileTracingExcludes must carry ${glob}`);
  }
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
