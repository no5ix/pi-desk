import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The context ring left the composer's control strip for the conversation header:
// `[folder] project  [branch] branch  [subagents] ✓ N ⚠ N ↻ N  [clock]  [context]`.
// It belongs with the conversation's other state, and its sentence (`37.6% ctx ·
// 161.8M tok`) is longer than a phone, so it is shown in the app's own tip — which
// opens on hover, focus **or a tap**, where a native `title` never opens.

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chip = await readFile(new URL("./TopbarContextChip.tsx", import.meta.url), "utf8");
const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const chatWindow = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const plugins = await readFile(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");

test("the composer carries no context control any more", async () => {
  assert.doesNotMatch(chatInput, /ContextUsageRing/, "the ring is not in the composer's row");
  await assert.rejects(readFile(new URL("./ContextUsageRing.tsx", import.meta.url)),
    "the composer's ring file is gone, so nothing can render it twice");
  // ChatInput no longer receives the numbers, but the chat keeps the callback: its own
  // usage command opens the header's panel.
  assert.doesNotMatch(chatInput, /contextUsage|sessionStats/);
  assert.match(chatWindow, /onSessionStatsPanelOpen/, "the usage command still reaches the panel");
});

test("the header renders the chip last, on a conversation only", () => {
  const block = appShell.match(/<div className="app-topbar-title"[\s\S]*?<\/div>/);
  assert.ok(block, "the title block is in the header");
  const row = block[0].slice(block[0].indexOf('className="app-topbar-subtitle-row"'));
  assert.ok(row.length > 0, "the subtitle row is inside the title block");
  const at = (name) => row.indexOf(name);
  assert.ok(at("<TopbarProjectChip") < at("<TopbarBranchChip"), "project, then branch");
  assert.ok(at("<TopbarBranchChip") < at("<TopbarSubagents"), "then the runs");
  assert.ok(at("<TopbarSubagents") < at("<TopbarContextChip"), "and the context is the row's last control");
  assert.match(appShell, /<TopbarContextChip\n\s*contextUsage=\{headerContextUsage\}\n\s*sessionStats=\{sessionStats\}\n\s*\/>/,
    "it reads the live state the chat reports, with the conversation's own numbers behind it");
  assert.match(appShell, /const headerContextUsage = contextUsage \?\? sessionStats\?\.contextUsage \?\? null;/,
    "a conversation the runtime does not hold keeps its context info: the file's numbers are the fallback");
  const gate = appShell.match(/\{showChat && !pageOpen && \(\s*<TopbarContextChip/);
  assert.ok(gate, "a page (Tasks, Scheduled, Artifacts) has no conversation to measure");
});

test("the chip is a control whose tip carries the sentence, not a native tooltip", () => {
  // `pop` is the shared pop transition: the tip is mounted while it says so, so a tip the
  // pointer left has time to fade (hooks/usePopTransition.ts).
  assert.match(chip, /const \{ tipId, pop, pos, tipRef, triggerProps \} = useTopbarTip<HTMLButtonElement>\(\);/);
  assert.match(chip, /className="app-topbar-context-hit"/);
  assert.match(chip, /aria-label=\{t\("chat\.contextTipTitle", \{ summary \}\)\}/,
    "the accessible name is the same sentence the tip shows");
  assert.doesNotMatch(chip, /\btitle=\{/, "no native tooltip: it never opens on a phone");
  // Out of the a11y tree once it is gone; while it animates away it is `pop.mounted` with
  // `is-closing`, so the tip fades instead of vanishing between two renders.
  assert.match(chip, /\{pop\.mounted \? \(\s*<TopbarTip/, "the tip is out of the a11y tree while closed");
  assert.match(chip, /<TopbarTipRow label=\{t\("chat\.ctxUsage"\)} value=\{summary\} \/>/);
  // The tip is the numbers and nothing else. A control inside a readout turns a label
  // into a target the pointer has to aim at, and the panel has its own way in: the
  // chat's usage command (`onSessionStatsPanelOpen`, hooks/useAgentSession.ts).
  assert.doesNotMatch(chip, /app-topbar-tip-action|appshell\.sessionStats/, "no row inside the tip acts");
  assert.doesNotMatch(chip, /aria-haspopup/, "and the ring opens nothing: it is a readout");
  assert.match(appShell, /onSessionStatsPanelOpen=\{openSessionStatsPanel\}/, "the panel keeps its way in from the chat");
});

test("nothing is shown when there is nothing to report", () => {
  assert.match(chip, /if \(summary === null\) return null;/,
    "a conversation that has never run gets no ring: an empty one reads as a spinner");
  assert.doesNotMatch(chip, /!contextUsage \|\| summary === null/,
    "the gate is the sentence, not the live reading: no `contextUsage` (a session the runtime does not hold, a model with no recorded window) must not empty the header");
  assert.match(chip, /const percent = contextUsage\?\.percent \?\? null;/, "an unknown percent is a neutral ring, not a crash");
  assert.match(chip, /const windowSize = contextUsage\?\.contextWindow \?\? 0;/, "and no window means no `Window` row, not a division");
  assert.match(chip, /const CTX_DANGER_PCT = 90;/);
  // The arc's colour is a token the stylesheet owns, so the row's states live in one
  // place; the one colour painted here is the high-risk red, which is never gated on the
  // pointer — a warning that needs a hover is a warning nobody sees.
  assert.match(chip, /const danger = pct >= CTX_DANGER_PCT;/);
  assert.match(chip, /\{ "--ctx-ring": "var\(--danger\)" \} as CSSProperties/);
  assert.match(chip, /stroke="var\(--ctx-ring\)"/, "the arc paints with the row's token");
  assert.ok(!/stroke=\{color\}/.test(chip), "no colour picked per render");
  assert.doesNotMatch(chip, /: "var\(--accent\)"/, "the ring is not accent at rest");
});

test("the chip is styled with the row's other controls", () => {
  for (const selector of [".app-topbar-project-hit,\n.app-topbar-branch-hit,\n.app-topbar-evaluator-hit,\n.app-topbar-context-hit {",
    ".app-topbar-project-hit:hover,", ".app-topbar-context-hit[aria-describedby]",
    ".app-topbar-project-hit:focus-visible,\n.app-topbar-branch-hit:focus-visible,\n.app-topbar-evaluator-hit:focus-visible,\n.app-topbar-context-hit:focus-visible {"]) {
    assert.ok(css.includes(selector), `the row's control rule covers the context chip (${selector.split("\n")[0]}…)`);
  }
  assert.match(css, /\.app-topbar-context \{[^}]*flex: 0 0 auto;/, "the ring never shrinks: the project name is what gives way");
  // …and at the narrow tiers the labels must be allowed to give way all the way to their
  // icons. With a 5em floor on the project and the ring pinned at `0 0 auto`, a long name
  // pushed the row's last controls past the title column's clip: the ring, the clock and the
  // counts vanished from the header on a phone. That is the report these two rules pin.
  assert.match(css, /max-width: 640px\) \{[\s\S]*?\.app-topbar-project \{\s*\/\*[\s\S]*?\*\/\s*min-width: 0;/,
    "a phone's row lets the labels shrink, so the ring is never clipped out of the row");
  assert.match(css, /\.app-topbar\[data-compact="true"\] \.app-topbar-project \{\s*\/\*[\s\S]*?\*\/\s*min-width: 0;/,
    "and so does a desktop header the panel squeezed");
  // Gray at rest, lit under the pointer: a permanent accent dot at the end of the row
  // pulls the eye off the branch, and the arc's fill — not its hue — is the value.
  const ringRest = css.match(/\.app-topbar-context-hit \{\s*--ctx-ring: var\(--text-dim\);\s*\}/);
  assert.ok(ringRest, "the ring is gray at rest, like the row's other glyphs");
  const ringLit = css.match(/\.app-topbar-context-hit:hover,[\s\S]*?\{\s*--ctx-ring: var\(--accent\);\s*\}/);
  assert.ok(ringLit, "hover lights the ring");
  assert.match(ringLit[0], /:focus-visible,/, "and the keyboard lights it");
  assert.match(ringLit[0], /\[aria-describedby\]/, "and a phone's tap keeps it lit while the tip is open");
  const value = css.slice(css.indexOf(".app-topbar-tip-value {"), css.indexOf("}", css.indexOf(".app-topbar-tip-value {")));
  assert.ok(value.includes("white-space: normal") && value.includes("overflow-wrap: anywhere"),
    "the tip's value never ellipsizes: it carries what the row cut");
});

test("no icon in the header is ever cut off — only the three names ellipsize", () => {
  // The bar's contract: the context ring and every other icon keep their whole glyph; the
  // session title, the project name and the branch name are the three things that get cut;
  // with room to spare the row shows everything whole. The report this pins: on a phone the
  // ring sat half under the task chip's plate and the row's focus outlines, "cut off a little".
  // 1. The thumb's tier grew the ring's hit box *with* air inside it: the 11px circle sits
  //    11px inside a 34px box, so a neighbour's :focus-visible outline (a 2px line at a 1px
  //    offset) crossing the row's 5px gap stops in the gap's own air, never on the ring.
  const coarseTier = css.slice(css.indexOf('@media (pointer: coarse)'));
  const ringCoarse = coarseTier.slice(coarseTier.indexOf(".app-topbar-context-hit {"));
  assert.match(ringCoarse, /min-width:\s*34px;/, "the box grew to hold the padding");
  assert.match(ringCoarse, /padding:\s*0 3px;/, "the ring keeps air inside its hit box");
  // The evaluator chip keeps its flush 28px box: it is not the row's last control and no
  // plate sits to its right at the row's end.
  const evaluatorCoarse = coarseTier.slice(coarseTier.indexOf(".app-topbar-evaluator-hit {"));
  assert.match(evaluatorCoarse, /min-width:\s*28px;\s*min-height:\s*28px;\s*padding:\s*0;/);
  // 2. The ring paints above every plate the bar can hand it. The actions group follows the
  //    title in the DOM, so its open and focused plates paint over a row that overflows its
  //    column; the ring is the row's last control and was the first thing they cut. Above
  //    the project/branch/evaluator chips (5) — an icon is painted over, never painted out.
  const contextBase = css.slice(css.indexOf(".app-topbar-context {\n"), css.indexOf(".app-topbar-project-hit,"));
  assert.match(contextBase, /position:\s*relative;/);
  assert.match(contextBase, /z-index:\s*6;/, "the ring out-paints the row's chips and the actions' plates");
  // 3. The actions' icon group never squeezes: the title is the bar's only shrinkable child
  //    (flex: 1 1 auto down to min-width: 0), so the tight pixels come off the three names
  //    and the More trigger, the panel toggle and the supervisor keep their full boxes.
  const actionsBase = css.slice(css.indexOf(".app-topbar-actions {\n"), css.indexOf("/* Only the first trailing group absorbs free space."));
  assert.match(actionsBase, /flex:\s*0 0 auto;/, "the icons keep their boxes; the names give way");
  // 4. The ring's own stroke runs out to the SVG box's edge (radius 4.625 + half the 1.75
  //    stroke = 5.5 = half of the 11 viewBox), so the SVG viewport's clip shaves the
  //    anti-aliased outer hairline of the circle at the phone's device-pixel ratio — that
  //    is the Safari reading of the icon being cut off a little. The viewport must be open.
  const svgRuleStart = css.indexOf('.app-topbar-context-hit svg {');
  assert.ok(svgRuleStart > 0, "the ring's svg has its own rule");
  const svgRule = css.slice(svgRuleStart, css.indexOf('}', svgRuleStart));
  assert.match(svgRule, /overflow:\s*visible;/, 'the stroke is not shaved by the SVG viewport');
});

test("the words exist in every language", () => {
  for (const key of ["chat.contextTipTitle", "chat.contextTipWindowLabel"]) {
    const hits = plugins.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(hits.length, 3, `${key} in en, zh-CN and zh-TW`);
  }
  assert.equal(plugins.match(/"chat\.contextTipTitle": "[^"]*\{summary\}/g)?.length, 3,
    "every translation carries the sentence through");
});
