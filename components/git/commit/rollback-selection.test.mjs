// The toolbar's "Roll back the selection" press acts on every selected unstaged file,
// unversioned ones included.
//
// Reported: on the Git view's Commit tab, selecting only UNVERSIONED files and pressing
// `Roll back the selection` did nothing — the press filtered untracked rows out of its
// path list before sending `rollbackFiles`, so a selection of nothing returned silently
// and the files stayed on disk. The server's rollbackFile already deletes a file that is
// not in HEAD (unstage, then unlink), so the press needs no such filter.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./CommitPanel.tsx", import.meta.url), "utf8");

/** The toolbar press's onClick body, as source. */
function rollbackPress() {
  const anchor = panel.indexOf('label={t("git.rollbackSelected")}');
  assert.ok(anchor > 0, "the toolbar carries the rollback-the-selection press");
  const start = panel.indexOf("onClick={() => {", anchor);
  assert.ok(start > anchor, "the press has an onClick");
  const end = panel.indexOf("\n          }}", start);
  assert.ok(end > start, "the press's onClick is closed");
  return panel.slice(start, end);
}

test("the rollback press does not filter unversioned files out of its paths", () => {
  const source = rollbackPress();
  assert.ok(
    !/status\s*!==\s*"untracked"/.test(source),
    "the press must not exclude untracked rows: selecting only UNVERSIONED files and rolling back must delete them",
  );
  assert.ok(
    !/status\s*===\s*"untracked"/.test(source),
    "the press carries no untracked special-case at all",
  );
});

test("the rollback press still skips staged rows and sends rollbackFiles", () => {
  const source = rollbackPress();
  assert.ok(/!entry\.staged/.test(source), "staged rows are not the press's to roll back");
  assert.ok(/act\("rollbackFiles"/.test(source), "the press sends the selection as one rollbackFiles command");
});