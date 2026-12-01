"use strict";

// Where Next's CLI entry is, for every launcher (`npm run dev`, `npm start`, `npm run web`,
// `npm run dev:lan`, the published `pi-web` command).
//
// Each launcher spawns `node <next bin> dev|start …` directly, because the `.bin` symlink
// may be absent (an npx install) and a `shell: true` spawn of a path with spaces breaks on
// Windows. The old fallbacks returned a *path that does not exist* when the checkout had no
// installed dependencies, so `npm run dev --port 30143` in a fresh worktree ended in
//
//   Error: Cannot find module '/…/node_modules/next/dist/bin/next'
//       at node:internal/modules/cjs/loader:1568
//
// which names neither the cause nor the fix. A linked worktree is a full checkout and needs
// its own `npm ci`, and that is the one thing this line can say for itself.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRequire } = require("node:module");

/** Every path that can hold Next's CLI entry in this checkout, best candidate first. */
function nextBinCandidates(pkgDir) {
  const localRequire = createRequire(path.join(pkgDir, "empty.js"));
  const roots = [];
  try {
    roots.push(localRequire.resolve("next/dist/bin/next"));
  } catch {
    // Not resolvable as an entry: fall through to the package-root spellings.
  }
  try {
    roots.push(path.join(path.dirname(localRequire.resolve("next/package.json")), "dist", "bin", "next"));
  } catch {
    // No next package at all.
  }
  roots.push(path.join(pkgDir, "node_modules", "next", "dist", "bin", "next"));

  const candidates = [];
  for (const root of roots) {
    // The published package's bin is the extensionless `dist/bin/next`; a `.js` sibling is
    // what a test fixture writes, so both spellings are checked.
    for (const candidate of [root, `${root}.js`]) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
}

/**
 * Next's CLI entry, resolved from `pkgDir`. Throws with the cause and the fix when the
 * checkout has no installed dependencies.
 */
function resolveNextBin(pkgDir) {
  for (const candidate of nextBinCandidates(pkgDir)) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(describeMissingNextBin(pkgDir));
}

/** The one paragraph a developer needs when Next is not installed here. */
function describeMissingNextBin(pkgDir) {
  const installedNodeModules = fs.existsSync(path.join(pkgDir, "node_modules"));
  return [
    "Pi Web cannot start: the Next.js CLI is not installed in this checkout.",
    `  checkout: ${pkgDir}`,
    `  looked for: ${nextBinCandidates(pkgDir).join(", ")}`,
    installedNodeModules
      ? "  cause: node_modules exists without a usable next package - the install is incomplete."
      : "  cause: this checkout has no node_modules. Every checkout, linked worktrees included, needs its own install.",
    "  fix: npm run ci:safe   (it stops this checkout's dev server and Pi SDK runtime first, and moves node_modules aside instead of deleting it under them; plain npm ci does neither)",
  ].join("\n");
}

module.exports = { resolveNextBin, nextBinCandidates, describeMissingNextBin };
