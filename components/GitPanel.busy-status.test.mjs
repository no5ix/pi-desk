// The Git panel's status row has to say **in progress**, not just name the work.
//
// Reported: while a branch's "Fetch its remote" ran, the row at the bottom of the
// Git view printed the bare words `Fetch its remote`. Two problems in one row: the
// words are the menu item's label, so a second after the press they read as a fact
// about the repository, and the glyph that was supposed to move beside them never
// painted — `git-panel-spin` sat on an **empty** `<span>`, so the animation ran on
// a box with no content and no size.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const ui = await readFile(new URL("./git/git-ui.tsx", import.meta.url), "utf8");
const api = await readFile(new URL("./git/git-api.ts", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
/** The views that run git: each one's presses report through the hook. */
const views = {
  "git/commit/CommitPanel.tsx": await readFile(new URL("./git/commit/CommitPanel.tsx", import.meta.url), "utf8"),
  "git/branch/BranchSidebar.tsx": await readFile(new URL("./git/branch/BranchSidebar.tsx", import.meta.url), "utf8"),
  "git/log/LogPanel.tsx": await readFile(new URL("./git/log/LogPanel.tsx", import.meta.url), "utf8"),
  "git/log/CommitDetail.tsx": await readFile(new URL("./git/log/CommitDetail.tsx", import.meta.url), "utf8"),
  "git/dialogs/GitDialogs.tsx": await readFile(new URL("./git/dialogs/GitDialogs.tsx", import.meta.url), "utf8"),
};

test("the running operation is named with an ellipsis and shown moving", () => {
  const start = panel.indexOf("{busy ? (");
  const end = panel.indexOf(") : current ? (");
  assert.ok(start > 0 && end > start, "the status row keeps its busy branch");
  const busy = panel.slice(start, end);

  assert.match(
    busy,
    /<span className="git-panel-spin" aria-hidden="true">\s*<GitRefreshIcon \/>\s*<\/span>/,
    "the refresh glyph the header's fetch button carries, turned — a row that only prints words is a row that looks finished",
  );
  assert.match(busy, /\{withRunningMark\(busy\)\}/, "the label ends with the ellipsis: `Fetch its remote…`");

  // The ellipsis is appended at render, so the shared translations stay usable
  // as menu items (`git.branchFetch` labels the branch row's menu too), and one
  // function owns the mark because a few translations already trail off
  // (`gitPanel.fetchRunning` is "Fetching the remotes…" in all three locales).
  assert.match(panel, /import \{ withRunningMark \} from "@\/lib\/git\/running-label";/,
    "the panel takes the rule from lib/git/running-label.ts");
  assert.ok(
    !/t\("[^"]*\u2026/.test(panel),
    "no translation the panel asks for grew an ellipsis of its own",
  );
});

test("the spin class paints, and honours reduced motion", () => {
  const start = css.indexOf(".git-panel-spin {");
  assert.ok(start > 0, "the class exists");
  const rule = css.slice(start, css.indexOf("\n}", start));
  assert.match(rule, /display:\s*inline-flex;/, "the box is laid out, so the svg it wraps has a size to rotate");
  assert.match(rule, /animation:\s*spin 0\.8s linear infinite;/, "and it turns");
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,400}\.git-panel-spin \{[^}]*animation: none;/,
    "the motion stays opt-out, as everywhere else in the app",
  );
});

test("the header's fetch button turns while its fetch runs", () => {
  assert.match(
    panel,
    /className=\{fetching \? "git-panel-spin" : undefined\}/,
    "the press, the disabled button, the turning glyph and the status row all say the same thing at once",
  );
});

test("a panel read that is still running turns the same arrow", () => {
  // The branches tree, the working-tree list and the shelves all read through
  // `GitState kind="loading"`, and its span was empty too: "Reading the branches…"
  // with nothing moving read as a finished row.
  assert.match(
    ui,
    /\{kind === "loading" \? <span className="git-panel-spin" aria-hidden="true"><GitRefreshIcon \/><\/span> : null\}/,
    "the loading state carries the glyph inside the box that turns",
  );
  assert.match(ui, /export function GitRefreshIcon\(\)/, "one refresh glyph, exported from the panel's own icon file");
  assert.ok(!/function RefreshIcon\(\)/.test(ui) && !/function RefreshIcon\(\)/.test(panel),
    "no local copy of the glyph left in the Git view");
});

test("**every** operation reports itself: the hook is the funnel, not the press", () => {
  // The report used to be a label each call site handed up (`onBusy(t("git.branchPush"))`),
  // so the row printed a menu item's words, and the presses that passed no label — a
  // conflict accept, a shelf apply, a pin, the merge banner — ran with the row still
  // showing the branch's news. `useGitMutation` reports and settles the operation
  // around the request, and the Git views have no label channel left to forget.
  assert.match(
    api,
    /const operation = host\.report\(describeGitOperation\(translateRef\.current, command, params, hint\)\);/,
    "the running words come from the command and its params, before the request",
  );
  assert.match(api, /\} finally \{\s*host\.settle\(operation\);\s*\}/,
    "and are cleared in the `finally`: git's own words about a failure end the row too");
  assert.match(panel, /<GitOperationContext\.Provider value=\{operationHost\}>/, "the panel owns the row");
  assert.match(panel, /const busy = operations\.length \? operations\[operations\.length - 1\]\.label : null;/,
    "the newest operation is the row's words");
  assert.match(panel, /setOperations\(\(current\) => \(current\.length \? current\.filter\(\(operation\) => operation\.id !== id\) : current\)\)/,
    "reports are counted: overlapping presses clear only their own");

  for (const [name, source] of Object.entries(views)) {
    assert.ok(!/\bonBusy\b(?!Change)/.test(source), `${name}: no label channel left — a press cannot skip the row`);
    assert.ok(!/act\(\s*t\(/.test(source), `${name}: no menu label is handed to the running row`);
  }
  assert.match(panel, /onBusyChange/ , "the shell's own busy line is fed from the same state");
});

test("the words come from one table, and the panel's own fetch uses it", () => {
  assert.match(panel, /import \{ describeGitOperation[^\n]*\} from "@\/lib\/git\/operation-labels";/,
    "the banner's presses (continue, abort, skip) name themselves from the table");
  assert.match(panel, /const fetchOperation = reportOperation\(t\("gitPanel\.fetchRunning"\)\);/,
    "the header's fetch reports like every other operation");
  assert.match(panel, /settleOperation\(fetchOperation\);/, "and settles with the answer");
  assert.ok(!/run\(t\("git\./.test(panel),
    "no banner button names its operation with its own label any more");
});

test("the row's words ellipsize in a narrow column, and it is announced", () => {
  const start = css.indexOf(".git-status-busy {");
  assert.ok(start > 0, "the busy row's class exists");
  const rule = css.slice(start, css.indexOf("\n}", start));
  assert.match(rule, /min-width:\s*0;/,
    "`Pushing the branch <a long branch name>…` gives the row's space to the text: the label ellipsizes, the glyph stays");
  assert.match(panel, /<div className="git-panel-status" role="status">/,
    "the row is a live region, so the words are announced and not only painted");
  assert.match(panel, /<span className="git-panel-spin" aria-hidden="true">/, "the glyph is decoration for the screen reader");
});

test("the foot row's refusal opens one tip, and never a native tooltip", () => {
  // Reported (2026-02): hovering a message in the Git view's bottom status bar popped a
  // second, smaller box beside the app's tip, repeating git's words. The row is one line,
  // so the tip is where the rest of git's answer lives; a box that repeats the row is noise.
  const start = panel.indexOf('<div className="git-panel-status" role="status">');
  const end = panel.indexOf('{dialog?.kind === "blame"');
  assert.ok(start > 0 && end > start, "the foot row is the region between the body and the dialogs");
  const row = panel.slice(start, end);

  // A `title` on one of the row's own elements is a native tooltip: slow, placed under the
  // pointer, clipped mid-word by the browser, and it cannot be limited to what the row needs.
  // The `title=` the row does pass are the tip *label* props of `GitStatusWarningItem`, which
  // never reach the DOM as an attribute.
  const titledSpan = row.match(/<span[^>]*\btitle=\{/);
  assert.ok(!titledSpan,
    `no element of the foot row carries a native title tooltip: ${titledSpan?.[0] ?? ""}`);
  assert.match(
    panel,
    /className="git-status-live file-viewer-live-status is-live"\s*\n\s*aria-label=\{t\("i18n\.liveSync"\)\}/,
    "the watcher's dot keeps its accessible name and wears no native tip",
  );

  // One refusal, one anchor, one tip. A refused `git continue` reaches the row twice — the
  // banner hands its words up and the mutation hook reports the same request — and two items
  // mean two anchors and two boxes for the one sentence.
  assert.match(
    panel,
    /operationError && !sameNewsAsStatusNotice\(operationError, statusNotice\)/,
    "the banner's copy is printed only when the row does not already wear the same news",
  );
  assert.match(panel, /function sameNewsAsStatusNotice\(/, "the rule is one function, not an inline guess");
  assert.match(ui, /const tipCarriesNews = tipBody\.trim\(\) !== text\.trim\(\);/,
    "and the tip itself opens only when it carries more than the row prints");
});

test("on a phone every foot-row warning is a press target for the same details tip", async () => {
  // Reported (2026-02): "on the mobile devices, all the warnings and errors on the git view
  // panel's bottom status bar should be clickable to see the details tip, it should reuse the
  // clicking or hovering over a error/warning on desktop devices logic". The foot row's words
  // ellipsize at the phone's width, so on a device with no hover the tip must answer a tap for
  // **every** warning — including the one-line refusals whose tip the desktop suppresses, where
  // the row itself is cut short.
  const tipImport = ui.match(/import \{[^}]*\} from "\.\.\/TopbarTip";/);
  assert.ok(tipImport && tipImport[0].includes("deviceCanHover"),
    "the device question is asked of the tip's own rule, not a second media query");
  assert.match(ui, /const pressOpensTip = tipCarriesNews \|\| !deviceCanHover\(\);/,
    "the tip opens on a press when it carries news, and on any warning for a device that cannot hover");
  assert.match(ui, /const anchorProps = pressOpensTip\b/, "the armed span is the press target");
  assert.match(ui, /pressOpensTip && pop\.mounted/, "and the tip renders for the armed press");
  assert.match(ui, /closest\("\.git-status-action"\)/,
    "the row's own action button keeps its press: the tap on the button acts, the rest opens the tip");
  const tip = await readFile(new URL("./TopbarTip.tsx", import.meta.url), "utf8");
  assert.match(tip, /export function deviceCanHover\(\)/,
    "the hover question is exported for reuse — one implementation across the app's tips");
});
