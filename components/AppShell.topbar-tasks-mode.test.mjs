import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const theme = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const modeSwitch = await readFile(new URL("./tasks/TasksModeSwitch.tsx", import.meta.url), "utf8");

// The Tasks page header: the page's glyph and the word stay **centred** over the bar exactly
// as every other page draws (the Tasks look is the Scheduled look). The sidebar reopen owns
// the header's **leftmost corner** (`order: -3`), and the Tasks / Calendar switch rides the
// corner lane beside it at `order: -2` — a direct child of the bar. The centred title row is
// a label layer over the whole bar, so the controls and the title never push each other. The
// switch is drawn, not written: list rows for the list mode and the month sheet for the
// calendar — its own marks, not the page's pulse — each word kept as the accessible name.
test("the Tasks page keeps the plain centred glyph+word title", () => {
  assert.ok(shell.includes('<PageKindGlyph view={topBarPageIcon} size={14} className="app-topbar-page-icon" />'));
  assert.ok(shell.includes(">{topBarTitle}</span>"));
  // The title line must not be replaced by the switch on the Tasks page.
  assert.doesNotMatch(shell, /tasksOpen \?\s*\(\s*<TasksModeSwitch/);
});

test("the switch is a direct child of the bar, in the corner lane beside the sidebar reopen", () => {
  assert.match(shell, /\{tasksOpen && \(\s*<TasksModeSwitch mode=\{tasksMode\} onModeChange=\{handleTasksModeChange\} \/>\s*\)\}/);
  assert.match(modeSwitch, /className="task-seg is-small app-topbar-tasks-mode"/);
  // The sidebar reopen is the bar's leftmost control: the corner lane (`order: -3`) is its own,
  // and it renders in the bar's flow — on the Tasks tab the mode switch sits beside it at -2.
  assert.match(shell, /style=\{\{ order: -3, flexShrink: 0 \}\}/);
});

test("the switch's CSS lane sits right of the sidebar reopen: bar flow, own size, pointer back", () => {
  const rule = theme.indexOf(".app-topbar .app-topbar-tasks-mode {");
  assert.ok(rule > 0, "the tasks-mode bar-lane rule is missing");
  const block = theme.slice(rule, theme.indexOf("}", rule));
  assert.match(block, /order:\s*-2;/);
  assert.match(block, /flex:\s*0 0 auto;/);
  assert.match(block, /align-self:\s*center;/);
  assert.match(block, /pointer-events:\s*auto;/);
  const backRule = theme.indexOf(".app-topbar .app-topbar-scheduled-back {");
  assert.ok(backRule > 0 && theme.slice(backRule, theme.indexOf("}", backRule)).includes("order: -3"));
});

test("the two modes are icons, each button keeps its word as the name and the tip", () => {
  // The list mode draws its own list glyph — rows with leading ticks. The page's pulse is
  // the centred title beside the switch; repeating it inside the switch would make one
  // drawing name two things.
  assert.doesNotMatch(modeSwitch, /TasksPageIcon/);
  assert.match(modeSwitch, /<ListModeIcon size=\{14\} \/>/);
  assert.match(modeSwitch, /d="M8 6h13M8 12h13M8 18h13M3 6h\.01M3 12h\.01M3 18h\.01"/);
  // The calendar mode draws the month sheet.
  assert.match(modeSwitch, /<CalendarModeIcon size=\{14\} \/>/);
  assert.match(modeSwitch, /<rect x="3" y="4" width="18" height="18" rx="2" \/>/);
  // Icon-only buttons: the word is the accessible name and the tip, never a text child.
  assert.match(modeSwitch, /aria-pressed=\{mode === "list"\}\s*aria-label=\{listLabel\}\s*title=\{listLabel\}/);
  assert.match(modeSwitch, /aria-pressed=\{mode === "calendar"\}\s*aria-label=\{calendarLabel\}\s*title=\{calendarLabel\}/);
  assert.ok(!/>\s*\{t\("tasks\.mode\./.test(modeSwitch), "the buttons must not render their words");
  // The glyph is centred in the plate.
  const rule = theme.indexOf(".app-topbar .app-topbar-tasks-mode > button {");
  assert.ok(rule > 0, "the icon-centring rule is missing");
  const block = theme.slice(rule, theme.indexOf("}", rule));
  assert.match(block, /display:\s*inline-flex;/);
  assert.match(block, /align-items:\s*center;/);
  assert.match(block, /justify-content:\s*center;/);
});

test("the page-title centring rules stay untouched for the centred glyph+word", () => {
  const centered = theme.indexOf(".app-topbar:has(.app-topbar-page-icon) .app-topbar-title-line {");
  assert.ok(centered > 0, "the centred page-title rule is missing");
  const block = theme.slice(centered, theme.indexOf("\n}\n", centered));
  assert.match(block, /justify-content:\s*center;/);
  assert.match(block, /padding-inline:\s*min\(var\(--topbar-page-title-inset\), 22vw\);/);
  // Nothing may left-align the Tasks page's title row any more.
  assert.ok(!theme.includes(".app-topbar:has(.app-topbar-tasks-mode) .app-topbar-title-line"));
});
