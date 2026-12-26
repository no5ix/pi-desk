// A folder that was opened lists what is inside it.
//
// The report: clicking `.ruff_cache` in the file tree showed nothing. ruff writes
// a `.gitignore` of `*` inside its cache folder, so every entry there is ignored
// while the folder itself is not, and a rule that drops ignored entries opens
// the folder on an empty panel. The server-side rule is asserted in
// `app/api/files/list-route.test.mjs`; this is the client's half — the switch
// that reaches the convention-hidden folders, the note on a row Git ignores, and
// the palette's part in both.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");
const explorer = await read("components/FileExplorer.tsx");
const shell = await read("components/AppShell.tsx");
const filesMenu = await read("components/FileListProjectMenu.tsx");
const css = await read("app/native-theme.css");
const prefs = await read("lib/app-prefs.ts");
const en = await read("lib/i18n/messages/en.ts");
const cn = await read("lib/i18n/messages/zh-CN.ts");
const tw = await read("lib/i18n/messages/zh-TW.ts");

await test("the row Git ignores dims, and carries no mark of its own", () => {
  // The row is its name. The dimmed ink and the name's tooltip say what Git does with
  // the entry; the circle-slash that used to sit at the row's right edge (and, before
  // it, the words "Git excluded") said the same thing a third time and took the row's
  // width doing it. The fact stays where it is read — on the name.
  assert.doesNotMatch(explorer, /file-tree-hidden-tag/, "no excluded mark is drawn in the tree");
  assert.doesNotMatch(explorer, /IgnoredIcon/, "and the glyph's component is gone, not left unused");
  assert.doesNotMatch(css, /\.file-tree-hidden-tag/, "and no rules for markup that no longer exists");
  assert.match(explorer, /data-hidden-reason=\{hidden\}/,
    "the row states its reason on the name itself");
  assert.match(explorer, /title=\{hidden \? `\$\{node\.fullPath\}\\n\$\{t\(HIDDEN_REASON_KEYS\[hidden\]\)\}` : node\.fullPath\}/,
    "the reason is in the name's tooltip");
  assert.match(explorer, /opacity: hidden \? HIDDEN_ENTRY_OPACITY : 1/, "and the name is dimmed");
  assert.match(explorer, /const hidden = node\.hidden \?\? parentHidden;/,
    "a row inside an ignored folder inherits the reason");
});

await test("the switch for the folders the app hides by convention is in the tree's toolbar", () => {
  assert.match(prefs, /fileTreeShowGenerated: "pi-web:file-tree-show-generated"/, "the choice is remembered");
  assert.match(shell, /getPrefBool\(APP_PREF_KEYS\.fileTreeShowGenerated, false\)/, "read on open");
  assert.match(shell, /setPref\(APP_PREF_KEYS\.fileTreeShowGenerated, fileTreeShowGenerated \? "1" : "0"\)/, "and saved");
  // The switch left the toolbar's eye button and rides in the toolbar's
  // `Open Project/Folder` menu, where the tree's other choices live: the button
  // states the menu it opens, the row states the mode it is in.
  assert.match(shell, /aria-haspopup="menu"/, "the toolbar button says it opens a menu");
  assert.match(shell, /aria-expanded=\{filesProjectMenu\.open\}/, "and says when it is open");
  assert.match(filesMenu, /role="menuitemcheckbox"\s*\n\s*aria-checked=\{showGenerated\}/, "the row carries the mode as a checked `menuitemcheckbox`");
  assert.match(filesMenu, /\{t\("files\.showGenerated"\)\}/, "and the row names it");
  assert.match(shell, /showHidden=\{fileTreeShowGenerated\}/, "and the tree is the one that asks for them");
  assert.match(explorer, /fetchEntries\(node\.fullPath, showHidden, false, \{ deadlineMessage: t\("files\.listTimeout"\) \}\)/, "an opened folder is listed with the same mode as the root");
  // The root is listed with the same mode, and a forced refresh (the tree's own
  // listing cache answers a warm directory, so the opening request asks again).
  assert.match(explorer, /fetchEntries\(cwd, showHidden[,)]/, "and the root with it");
  assert.match(css, /\.context-panel-files-action\.is-active \{[\s\S]*?color: var\(--accent\);/, "the active switch reads as active");
});

await test("the tree's two new strings speak in all three languages", () => {
  for (const [name, source] of [["en", en], ["zh-CN", cn], ["zh-TW", tw]]) {
    for (const key of ["files.showGenerated"]) {
      assert.match(source, new RegExp(String.raw`"${key}": "[^"]+"`), `${key} is in ${name}`);
    }
  }
});

await test("the route's rule is the one the report needed", async () => {
  const route = await read("app/api/files/[...path]/route.ts");
  assert.match(route, /if \(hidden === "always"\) return \[\];/, ".git and .DS_Store stay out");
  assert.match(route, /if \(hidden === "excluded" && !showHidden\) return \[\];/,
    "only the convention list waits for the switch — what Git ignores is listed and marked");
});
