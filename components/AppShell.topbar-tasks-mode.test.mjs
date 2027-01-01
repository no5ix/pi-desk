import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const theme = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const modeSwitch = await readFile(new URL("./tasks/TasksModeSwitch.tsx", import.meta.url), "utf8");

// The Tasks page's centred title row (`.app-topbar:has(.app-topbar-page-icon)
// .app-topbar-title-line`) is an absolute, flex-centred label over the whole bar. The
// mode switch rides that row **at its left end** (by request), so the header names the
// page and switches its modes from the corner the reader's eye starts at.
test("the Tasks mode switch wears the class the header's left lane is keyed on", () => {
  assert.match(modeSwitch, /className="task-seg is-small app-topbar-tasks-mode"/);
  assert.match(shell, /tasksOpen \? \(\s*\n\s*<TasksModeSwitch mode=\{tasksMode\} onModeChange=\{handleTasksModeChange\} \/>/);
});

test("the Tasks page's title row takes the header's left end, not the centred label", () => {
  const centered = theme.indexOf(".app-topbar:has(.app-topbar-page-icon) .app-topbar-title-line {");
  const leftAligned = theme.indexOf(".app-topbar:has(.app-topbar-tasks-mode) .app-topbar-title-line {");
  assert.ok(centered > 0, "the centred page-title rule is missing");
  assert.ok(leftAligned > centered, "the left-end rule must come after the centring rule it beats");
  const block = theme.slice(leftAligned, theme.indexOf("}", leftAligned));
  assert.match(block, /justify-content:\s*flex-start;/);
  assert.match(block, /padding-inline:\s*0;/);
});

test("the switch keeps a lane past the sidebar's reopen plate", () => {
  const rule = theme.indexOf(".app-topbar:has(> .native-icon-button):has(.app-topbar-tasks-mode) .app-topbar-title-line");
  assert.ok(rule > 0, "the reopen-plate lane rule is missing");
  assert.match(theme.slice(rule, theme.indexOf("}", rule)), /padding-left:\s*42px;/);
});

test("the switch takes the pointer back from the label layer", () => {
  const rule = theme.indexOf(".app-topbar .app-topbar-tasks-mode {");
  assert.ok(rule > 0, "the pointer-events rule is missing");
  assert.match(theme.slice(rule, theme.indexOf("}", rule)), /pointer-events:\s*auto;/);
});
