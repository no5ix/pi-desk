import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// The panel's tab strip, as the phone meets it: a `+` that opens a shell, a box a
// thumb can hit, and tabs a user can tell apart.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

test("the strip's `+` opens a shell, it does not reopen the one that is there", () => {
  // The user's report: on a phone the button did nothing. `handleOpenTerminal` looked
  // up the project's existing tab, found the restored shell, and its tap only moved
  // the focus into that shell's input field: the strip came back exactly as it was.
  const handler = appShell.slice(
    appShell.indexOf("const handleOpenTerminal = useCallback"),
    appShell.indexOf("Opening the panel opens the project's shell"),
  );
  assert.ok(handler.length > 300, "the handler is in AppShell");
  assert.match(handler, /cwd: string, options\?: \{ newTab\?: boolean \}/, "the caller says what it wants");
  assert.match(handler, /const existing = options\?\.newTab \? undefined : terminalTabs\.find/, "a `+` creates a tab, it never adopts one");
  assert.match(appShell, /openMenuItems=\{tabOpenMenuItems\}/,
    "the strip's `+` is a menu now: a terminal, a file, a folder, a temp file");
  assert.match(appShell, /id: "terminal",[\s\S]*?handleOpenTerminal\(cwd, \{ newTab: true \}\)/,
    "the menu's terminal row is that caller: a new shell, never a focus move into the shell that is there");
  assert.doesNotMatch(appShell, /onNewTerminal=\{/, "the row no longer hands TabBar a single action");
  // Opening the panel is no caller at all: the panel shows what the reader left, so
  // the toggle creates no shell and moves into no shell. A shell the panel is already
  // showing only gets the focus (the phone's keyboard gesture).
  const focusCall = "if (shownTerminal && !focusTerminalComposerFromTouch(shownTerminal.id)) focusTerminalInputFromTouch(shownTerminal.id);";
  const toggle = appShell.slice(appShell.indexOf("const handleRightPanelToggle = useCallback"), appShell.indexOf(focusCall) + focusCall.length);
  assert.ok(toggle.length > 200, "the toggle is in AppShell");
  assert.doesNotMatch(toggle, /handleOpenTerminal\(/, "opening the panel opens the panel: no shell is created, none is switched to");
  assert.match(toggle, /const shownTerminal = terminalTabs\.find\(\(tab\) => tab\.id === activeFileTabId && !tab\.closing\);[\s\S]*?if \(shownTerminal && !focusTerminalComposerFromTouch\(shownTerminal\.id\)\) focusTerminalInputFromTouch\(shownTerminal\.id\);/,
    "only the shell already on screen takes the focus, and only from a tap");
});

test("two shells in one folder are numbered, a lone shell keeps the folder's name", () => {
  const block = appShell.slice(appShell.indexOf("const terminalPanelTabs = useMemo"), appShell.indexOf("const panelTabs: Tab[] = useMemo"));
  assert.ok(block.length > 300, "the terminal tabs are built in their own memo");
  assert.match(block, /perCwd\.set\(tab\.cwd, \(perCwd\.get\(tab\.cwd\) \?\? 0\) \+ 1\)/, "the folder's shells are counted");
  assert.match(block, /label: \(perCwd\.get\(tab\.cwd\) \?\? 1\) > 1 \? `\$\{name\} \$\{n\}` : name/, "the second shell is named by its number, the first stays itself");
  assert.match(appShell, /orderPanelTabs\(\[\.\.\.fileTabs, \.\.\.terminalPanelTabs,/, "the panel's strip takes the named tabs");
});

test("the strip's icon buttons are finger-sized", () => {
  // 28px is a desktop box. On a phone the strip's `+` is the control whose tap showed
  // nothing at all, and a thumb landing beside it is the same experience twice.
  const coarse = css.match(/@media \(pointer: coarse\) \{([^}]*\{[^}]*\})*/g) ?? [];
  const rules = css.match(/\.file-tab-add,\s*\.file-workbench-icon-button \{[\s\S]*?\}/g) ?? [];
  const joined = coarse.join("\n") + "\n" + rules.join("\n");
  assert.match(joined, /\.right-panel-tab-strip > \.file-tree-toggle,/, "the file-list toggle is raised with it: the row's two icon buttons stay one size");
  assert.match(rules.join("\n"), /width: 36px;\s*height: 36px;\s*flex-basis: 36px;/, "36px inside the strip's 48px row");
});
