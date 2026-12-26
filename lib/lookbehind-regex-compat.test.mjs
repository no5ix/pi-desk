/**
 * Safari before 16.4 cannot parse a RegExp lookbehind literal — the whole
 * chunk dies with "SyntaxError: Invalid regular expression: invalid group
 * specifier name" and the page never boots. iOS 16.2 met exactly that opening
 * `/` (#753); an iPad met it again in the chat page's markdown renderer,
 * where `@lobehub/streamdown/es/latex.mjs` shipped five such literals.
 *
 * The rule this test pins:
 *
 * 1. No app module the browser loads writes a lookbehind regex literal. A
 *    regex feature cannot be transpiled away, so the source must not use it.
 * 2. The vendor modules that ship lookbehind are rewritten by
 *    `lib/gfm-autolink-email-loader.cjs`, and the rules for them live in
 *    `next.config.ts` for BOTH bundlers (Turbopack dev and webpack build).
 * 3. The loader rewrite of each real vendor file leaves zero lookbehind
 *    literals outside `new RegExp("...")` strings.
 *
 * Server-only modules are the listed exception: Node parses lookbehind fine,
 * and a client must never import a file on that list.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";

import loader from "./gfm-autolink-email-loader.cjs";

const { findRegexLiterals, rewriteGfmAutolinkEmailRegex } = loader;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOOKBEHIND = /\(\?<[=!]/;

/** Every file in these trees is scanned: components/hooks/pages ship to the
 *  browser, and a `lib/` module can be pulled into a client graph by any
 *  import, so all of it must parse on old Safari. */
const SCANNED_TREES = ["app", "components", "hooks", "lib", "public"];
/** Server-only exceptions (Node parses lookbehind; never import from a client). */
const SERVER_ONLY = new Set(["lib/chat-file-access.ts"]);
const SKIPPED = /(\.test\.[^/]*|\.d\.ts|gfm-autolink-email-loader\.cjs|lib\/sandbox\/vendor\/)/;

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) yield path;
  }
}

function lookbehindLiterals(source) {
  return findRegexLiterals(source).filter((literal) => LOOKBEHIND.test(literal.pattern));
}

describe("lookbehind regex compatibility (Safari < 16.4, #753)", () => {
  it("no browser-shipped app source writes a lookbehind regex literal", () => {
    const offenders = [];
    for (const tree of SCANNED_TREES) {
      for (const file of sourceFiles(join(ROOT, tree))) {
        const rel = relative(ROOT, file).split(sep).join("/");
        if (SKIPPED.test(rel) || SERVER_ONLY.has(rel)) continue;
        const source = readFileSync(file, "utf8");
        if (!source.includes("(?<")) continue;
        for (const literal of lookbehindLiterals(source)) {
          offenders.push(`${rel}: ${literal.pattern.slice(0, 80)}`);
        }
      }
    }
    assert.deepEqual(offenders, [], "Safari before 16.4 SyntaxErrors on these literals; rewrite the pattern (no lookbehind) or route a vendor module through lib/gfm-autolink-email-loader.cjs");
  });

  it("next.config.ts rewrites every vendor lookbehind module in both bundlers", () => {
    const config = readFileSync(join(ROOT, "next.config.ts"), "utf8");
    // Turbopack rules (`next dev`) and webpack rules (`next build`) both.
    assert.ok(config.includes('"**/mdast-util-gfm-autolink-literal/lib/index.js": { loaders: [gfmAutolinkEmailLoader] }'),
      "turbopack rule for mdast-util-gfm-autolink-literal");
    assert.ok(config.includes('"**/@lobehub/streamdown/es/latex.mjs": { loaders: [gfmAutolinkEmailLoader] }'),
      "turbopack rule for @lobehub/streamdown/es/latex.mjs");
    assert.ok(config.includes("mdast-util-gfm-autolink-literal[\\\\/]lib[\\\\/]index\\.js"),
      "webpack rule for mdast-util-gfm-autolink-literal");
    assert.ok(config.includes("@lobehub[\\\\/]streamdown[\\\\/]es[\\\\/]latex\\.mjs"),
      "webpack rule for @lobehub/streamdown/es/latex.mjs");
  });

  it("the loader rewrite leaves the installed vendor modules free of unparseable literals", () => {
    const modules = {
      "mdast-util-gfm-autolink-literal": "./lib/index.js",
      // Resolves to es/index.mjs; latex.mjs sits beside it.
      "@lobehub/streamdown": "./latex.mjs",
    };
    for (const [name, rel] of Object.entries(modules)) {
      const entry = new URL(import.meta.resolve(name));
      const source = readFileSync(new URL(rel, entry), "utf8");
      const rewritten = rewriteGfmAutolinkEmailRegex(source);
      assert.deepEqual(lookbehindLiterals(rewritten).map((l) => l.pattern), [], `${name} keeps a raw lookbehind`);
      for (const literal of findRegexLiterals(rewritten)) {
        new RegExp(literal.pattern, literal.flags); // constructible as written
      }
    }
  });
});
