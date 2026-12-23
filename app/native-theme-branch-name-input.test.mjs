import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The branch-name field in the new-worktree form ("Create a new branch based on ...").
//
// Its background is explicit per theme: #EDEDED in light, #2B2B2D in dark. The
// first attempt (cfb01457) set exactly those values and the field still showed
// --surface-muted: the popover-wide rule
//   .native-popover input:not([type="checkbox"]):not([type="radio"]):not(...)
// paints every popover input `background: var(--surface-muted) !important`,
// which outranks `.sidebar-project-context-menu-form input` on specificity
// (and even `!important` on both sides, since the :not() stack counts). The
// form input is therefore excluded from that rule with
// `:not(.sidebar-project-context-menu-form input)` -- the same escape the
// filter box above it uses -- so the form rules are the only ones left.

const css = (await readFile(new URL("./native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("^" + escaped + "\\s*\\{", "gm");
  for (let start = re.exec(css); start; start = re.exec(css)) {
    const open = start.index + start[0].length;
    const close = css.indexOf("}", open);
    assert.notEqual(close, -1, selector + "'s rule is closed");
    return css.slice(open, close);
  }
  return assert.fail("the sheet styles " + selector + " as a rule of its own");
}

function backgroundOf(selector) {
  const match = ruleBody(selector).match(/background:\s*([^;]+);/);
  assert.ok(match, selector + " sets a background");
  return match[1].trim();
}

test("the branch-name input is #EDEDED in the light theme", () => {
  assert.equal(backgroundOf(".sidebar-project-context-menu-form input"), "#EDEDED");
});

test("the branch-name input is #2B2B2D in the dark theme", () => {
  assert.equal(backgroundOf("html.dark .sidebar-project-context-menu-form input"), "#2B2B2D");
});

test("the popover-wide input rule excludes the branch-name form input", () => {
  const selector = '.native-popover input:not([type="checkbox"]):not([type="radio"]):not(.sidebar-project-context-menu-filter-input):not(.composer-plus-model-filter-input):not(.sidebar-project-context-menu-form input)';
  assert.match(ruleBody(selector), /background:\s*var\(--surface-muted\)\s*!important;/);
});
