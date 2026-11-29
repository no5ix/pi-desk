/**
 * The upstream compatibility suite.
 *
 * Every test here is the reference extension's own scenario: its document, its
 * caret, its command, its expected document and caret. The scenarios are the
 * imported data in `upstream-scenarios.mjs` (see
 * `scripts/import-upstream-markdown-tests.mjs`), so a test name in this file is
 * an upstream test name, and an upstream change arrives as a diff in the data.
 *
 * What the suite asserts is behaviour: the text, the caret, the selection, the
 * notice, and how many times the editor was told to write (one command, one
 * undo step). A scenario this app cannot represent, or answers on purpose, is
 * scored as `skip` with the reason from `upstream-exceptions.mjs` — never as a
 * pass.
 *
 * `node --test lib/editor/markdown/upstream/` runs it;
 * `node scripts/markdown-compat-report.mjs` prints the feature-by-feature table.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { runLinkCase, runSlugCase, runUpstreamScenario } from "./upstream-adapter.mjs";
import { HAND_PORTED_SCENARIOS } from "./upstream-exceptions.mjs";
import { UPSTREAM_LINK_CASES, UPSTREAM_SCENARIOS, UPSTREAM_SLUG_CASES } from "./upstream-scenarios.mjs";

const renderPosition = (at) => `(${at.line},${at.column})`;
const renderRange = (range) => `${renderPosition(range.start)}..${renderPosition(range.end)}`;

function describeText(lines) {
  return lines.map((line, line1) => `${String(line1).padStart(3, " ")} | ${JSON.stringify(line)}`).join("\n");
}

/** One upstream scenario, one test, with a failure message that reads as a diff. */
function testScenario(scenario) {
  test(scenario.id, (t) => {
    const result = runUpstreamScenario(scenario);
    if (result.unsupported.length > 0) {
      // Said, not hidden: the report counts these and the reason is upstream's,
      // not a "TODO".
      t.skip(result.unsupported.join("; "));
      return;
    }
    if (result.unhandled.length > 0) {
      assert.fail(`${scenario.id}: the editor was handed a command the buffer cannot run: ${result.unhandled.join(", ")}`);
    }
    if (!result.textMatches) {
      assert.fail(
        `${scenario.id}\ndocument differs\n--- expected (upstream) ---\n${describeText(result.expectedLines)}\n`
        + `--- actual (pi-desk) ---\n${describeText(result.lines)}\n`
        + `caret expected ${renderRange(result.expected)} active ${renderPosition(result.expected.active)}, `
        + `actual ${renderRange(result.selection)} active ${renderPosition(result.selection.active)}`,
      );
    }
    assert.ok(
      result.selectionMatches,
      `${scenario.id}\nselection: expected ${renderRange(result.expected)}, actual ${renderRange(result.selection)}`,
    );
    assert.ok(
      result.activeMatches,
      `${scenario.id}\ncaret: expected ${renderPosition(result.expected.active)}, actual ${renderPosition(result.selection.active)}`,
    );
  });
}

for (const scenario of UPSTREAM_SCENARIOS) testScenario(scenario);
for (const scenario of HAND_PORTED_SCENARIOS) testScenario(scenario);

// ── The two unit suites ─────────────────────────────────────────────────────

for (const slugCase of UPSTREAM_SLUG_CASES) {
  test(`slugify (${slugCase.mode}) ${JSON.stringify(slugCase.raw)}`, (t) => {
    const result = runSlugCase(slugCase);
    if (result.unsupported) {
      t.skip(`${result.unsupported}: this app ships github, gitlab, gitea and vscode anchors. The reference's anchor for this heading is ${JSON.stringify(slugCase.slug)}.`);
      return;
    }
    assert.equal(result.actual, result.expected, `slugify(${JSON.stringify(slugCase.raw)}, ${slugCase.mode})`);
  });
}

for (const linkCase of UPSTREAM_LINK_CASES) {
  test(`isSingleLink ${JSON.stringify(linkCase.text)} is ${linkCase.isLink}`, () => {
    const result = runLinkCase(linkCase);
    assert.equal(result.actual, result.expected, `isSingleLink(${JSON.stringify(linkCase.text)})`);
  });
}
