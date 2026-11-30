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
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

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
