import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The checkout may use CRLF (Windows); normalize so the exact multiline
// probes below match regardless of line endings.
const source = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/**
 * Layout sentinels.
 *
 * The first two guard upstream segment D regressions (0e36743):
 *
 * 1. The "Center: chat" column closed right after the topbar, turning the
 *    chat wrapper into a second flex:1 ROW child: the viewport split 50/50
 *    between an empty topbar column and the chat (the "huge blank middle").
 * 2. The right-panel toggle/backdrop/resizer/panel block sat AFTER the row
 *    close, i.e. as flex-COLUMN children of .app-shell: the closed panel's
 *    content height still stole vertical space from the chat row.
 *
 * The third pins the 2026-09 full-height sidebar restructure: the sidebar is
 * a direct child of the outer row and the topbar moved into the main column
 * that follows it, so the topbar starts at the center column and the sidebar
 * runs the full window height (no blank strip above the sidebar).
 *
 * The fourth pins the right panel as a full-height embedded pane: it remains
 * a sibling of the main column, while hairline chrome and a shared header
 * surface tie it back into the shell.
 */
test("chat wrapper stays inside the center column (no 50/50 topbar split)", () => {
  // The column must NOT close between the topbar and the chat content block:
  // the early close looked like `</div>` directly between the mobile trust
  // warning and the Chat content comment.
  assert.doesNotMatch(
    source,
    /renderProjectTrustWarning\(true\)\}\n\s*<\/div>\n\s*\{\/\* Chat content \*\//,
    "column closed before the chat wrapper — chat would split 50/50 with the topbar column",
  );
});

test("right panel block is a row child (row closes after the panel, not before)", () => {
  const rowOpen = source.indexOf('display: "flex", flex: 1, minHeight: 0, overflow: "hidden"');
  assert.ok(rowOpen !== -1, "row container not found");
  const panelIdx = source.indexOf("right-panel-container");
  assert.ok(panelIdx > rowOpen, "right panel JSX must come after the row opens");
});

test("topbar sits in the main column after the sidebar (sidebar runs full height)", () => {
  const sidebarHandle = source.indexOf('data-resize-handle="sidebar"');
  assert.ok(sidebarHandle !== -1, "sidebar resize handle not found");
  const topbar = source.indexOf("Top bar with sidebar toggle");
  assert.ok(topbar > sidebarHandle, "topbar must render after the sidebar, inside the main column");

  // The tail must close panel → outer row → shell in direct succession; more
  // closes means the panel slid back under the topbar inside the main column.
  const panelIdx = source.indexOf("right-panel-container");
  const tail = source.slice(panelIdx);
  const nesting = tail.indexOf("          )}\n      </div>\n      </div>\n    </div>\n    {settingsSection");
  assert.ok(nesting !== -1, "panel close must be followed by outer row, then shell close");
});

test("file panel stays a full-height embedded pane", () => {
  const mainColumn = source.indexOf('className="app-main-column"');
  const center = source.indexOf("{/* Center: chat */}");
  const panelIdx = source.indexOf("right-panel-container");
  assert.ok(mainColumn !== -1 && center > mainColumn && panelIdx > center, "layout markers not found in order");
  // Between the center column and the panel, the inner row and the main
  // column must both close; otherwise the topbar spans the panel again.
  const between = source.slice(center, panelIdx);
  assert.match(
    between,
    /\n      <\/div>\n        <\/div>\n      <\/div>\n\n      \{\/\*\n        The panel's way in is the topbar's own control/,
    "center column, inner row and main column must close before the panel block",
  );
  assert.match(
    source,
    /borderLeft: "var\(--hairline\) solid var\(--separator\)"/,
    "the embedded pane must keep a neutral fallback edge for full-width mode",
  );
  const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(css, /Right panel as an embedded workbench/);
  assert.match(css, /\.right-panel-container:not\(\.right-panel-full-width\) \{\s*\n\s*border-left: var\(--hairline\) solid var\(--separator\) !important;/);
});

/**
 * The workspace panel's control and the width its columns share.
 *
 * The phone's collapse control used to be a `position: fixed` overlay beside the
 * topbar, in the topbar's own square. The topbar paints above it (its z-index is the
 * shell's chrome layer), so on the device in the screenshot there was no button to
 * press: it was in the DOM, in the corner, and painted over. A control the user is
 * told to press has to be in the bar that owns the corner, and that is one control at
 * every width — so there is no overlay left to layer, no reserved lane to keep in
 * step with the bar's own padding, and no breakpoint that decides where the button is.
 *
 * The width rule belongs here for the same reason: the panel's narrow test decides
 * whether the file tree keeps its column. Answered by a measurement that has not
 * happened — a dev-mode mount runs the panel body ref's cleanup, which disconnects
 * its ResizeObserver and leaves the width at 0 — the tree kept 300px of a 538px
 * panel, the Markdown outline's fixed 268px column took the remaining 240px, the
 * document's column fell to nothing, and Monaco mounted 0 wide: every character on a
 * line of its own, which reads as a file with no content in it.
 */
test("the panel toggle is the topbar's control at every width", () => {
  assert.match(source, /\{renderMainFileToggle\(\)\}/, "the toggle is the topbar's control unconditionally — a page never hides it");
  assert.doesNotMatch(source, /!isMobile && showFilePanelToggle/, "no width decides where the control lives");
  assert.doesNotMatch(source, /right-panel-toggle-button/, "the fixed overlay is gone, not hidden");
});

test("an unmeasured panel is not a wide panel", () => {
  assert.match(
    source,
    /const panelMeasuredWidth = panelBodyWidth \|\| rightPanelWidth;/,
    "the narrow test answers from the resizer's width before the body is measured",
  );
  assert.match(
    source,
    /panelMeasuredWidth > 0 && panelMeasuredWidth < FILE_TREE_AUTO_COLLAPSE_WIDTH/,
  );
});

test("the panel's side columns never eat the document's width", () => {
  const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    css,
    /\.file-toc \{[\s\S]*?max-width: 45%;/,
    "the outline is a guest in the document's row, never its owner",
  );
});
