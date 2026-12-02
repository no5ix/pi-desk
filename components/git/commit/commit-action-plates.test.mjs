// The commit row's two presses are one choice, so they wear one plate.
//
// Reported: on the Git view's Commit tab, the `Commit` glyph sat on the accent fill
// (`is-primary`) while the `Commit, then push to the upstream` glyph right beside it sat on
// the plain hover fill — two same-sized boxes at the end of one row, one of them lit, which
// read as a primary action and a secondary action when they are the two halves of one
// decision (commit, or commit and push). The pair now shares the base plate, and the shared
// hover step, so both fill and highlight match.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./CommitPanel.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../../../app/native-theme.css", import.meta.url), "utf8");

/**
 * The two presses at the right edge of the message area, as source.
 * `title={t("git.commitPushHint")}` names the push press; the check glyph is the commit.
 */
function actionRow() {
  const start = panel.indexOf('<div className="git-message-actions">');
  assert.ok(start > 0, "the commit page has its message actions row");
  const end = panel.indexOf("<CommitCheckIcon />", start);
  assert.ok(end > start, "the commit page's commit press is there");
  return panel.slice(start, end + "<CommitCheckIcon />".length);
}

/** Class list of the button element whose markup contains `marker`. */
function classListOf(source, marker) {
  const at = source.indexOf(marker);
  assert.ok(at > 0, `the actions row carries the press with ${marker}`);
  const buttonStart = source.lastIndexOf("<button", at);
  const button = source.slice(buttonStart, at);
  const className = /className=\{?"([^"]*)"/.exec(button);
  assert.ok(className, `the press with ${marker} has a class list`);
  return className[1].split(/\s+/).filter(Boolean).sort();
}

test("the commit and commit-and-push presses carry the same classes", () => {
  const row = actionRow();
  const push = classListOf(row, 'title={t("git.commitPushHint")}');
  const commit = classListOf(row, "CommitCheckIcon");

  assert.deepEqual(
    commit,
    push,
    "one class list for both presses: a plate added to one of them is a plate the pair no longer shares",
  );
  assert.ok(push.includes("git-inline-button") && push.includes("is-icon"), "both are the Git view's icon plate");
  assert.ok(!push.includes("is-primary"), "neither wears the accent plate the lone primary presses keep");
});

test("the base plate and its hover step are the pair's fill and highlight", () => {
  const base = css.slice(css.indexOf(".git-inline-button {"), css.indexOf(".git-inline-button:hover"));
  assert.match(base, /background:\s*var\(--bg-hover\);/, "the plate is the app's hover step");

  const hover = css.slice(css.indexOf(".git-inline-button:hover"), css.indexOf(".git-inline-button:disabled"));
  assert.match(hover, /\.git-inline-button:hover:not\(:disabled\) \{/, "one hover rule for every git inline button");
  assert.match(hover, /background:\s*var\(--bg-selected\);/, "a press steps to the selected fill");

  // The accent plate exists for the word presses elsewhere in the view (the dialogs'
  // Confirm, the merge banner's Continue). A hover rule that lost to `.is-primary` would
  // highlight a lit plate one way and a plain plate another, so its specificity is pinned.
  const specificity = (selector) =>
    (selector.match(/[.#:][\w-]+/g) ?? []).filter((token) => token !== ":not").length;
  const hoverSelector = /\.git-inline-button:hover:not\(:disabled\)/.exec(css)?.[0] ?? "";
  const primarySelector = /\.git-inline-button\.is-primary/.exec(css)?.[0] ?? "";
  assert.ok(hoverSelector && primarySelector, "both rules exist");
  assert.ok(
    specificity(hoverSelector) >= specificity(primarySelector),
    "the hover step outranks the accent plate, so the two presses light the same way",
  );
});
