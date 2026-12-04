import assert from "node:assert/strict";
import test from "node:test";

import { defaultFileDisplayModeForPath, resolveInitialFileDisplayMode, resolveInitialWrapLines } from "./file-viewer-state.ts";

test("a restored display mode wins over a stale open hint", () => {
  const state = {
    displayMode: "source",
    wrapLines: true,
    scrollTop: 80,
    scrollLeft: 0,
  };

  assert.equal(resolveInitialFileDisplayMode(state, "diff"), "source");
});

test("the open hint is used only before viewer state has been saved", () => {
  assert.equal(resolveInitialFileDisplayMode(undefined, "diff"), "diff");
  assert.equal(resolveInitialFileDisplayMode(), "source");
});

test("markdown and html open on their preview without a restored mode or hint", () => {
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/notes.MDX"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/page.html"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/page.htm"), "preview");
  // Only the extensions the read endpoint can render get the default.
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/notes.markdown"), "source");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/index.ts"), "source");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/Makefile"), "source");
});

test("a restored mode and an open hint still win over the path default", () => {
  const state = {
    displayMode: "source",
    wrapLines: false,
    scrollTop: 0,
    scrollLeft: 0,
  };

  assert.equal(resolveInitialFileDisplayMode(state, undefined, "/repo/AGENTS.md"), "source");
  assert.equal(resolveInitialFileDisplayMode(undefined, "diff", "/repo/AGENTS.md"), "diff");
});

test("a CSV or TSV file opens as its table (F1)", () => {
  assert.equal(defaultFileDisplayModeForPath("/repo/data/sales.csv"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/data/regions.TSV"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts"), "source");
});

test("the desktop app opens every file in the editor; the web app opens it to be read", () => {
  // Desktop: the editor is the first view, whatever the file's kind — a prose file
  // and a source file open the same way, because the shell is an editor.
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/Makefile", "desktop"), "edit");
  // Even a file the editor cannot hold is *asked for* in the editor: the viewer's
  // `effectiveDisplayMode` answers `source` once the read endpoint reports bytes, and
  // that fallback is pinned by `components/FileViewer.state.test.mjs`. The rule here
  // is the shell's, so it does not consult the extension at all.
  assert.equal(defaultFileDisplayModeForPath("/repo/assets/logo.png", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath(undefined, "desktop"), "edit");
  // Web: the rendered document where the viewer has one, the source where it does not.
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md", "web"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/data/sales.csv", "web"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts", "web"), "source");
  // The web default is the app's default, so an omitted host is "web".
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/src/app.ts", "desktop"), "edit");
});

test("prose wraps by default, code and logs keep their columns, a saved choice wins (F3)", () => {
  assert.equal(resolveInitialWrapLines(undefined, "/repo/README.md"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/notes.txt"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/src/app.ts"), false);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/server.log"), false);
  assert.equal(resolveInitialWrapLines({ wrapLines: false }, "/repo/README.md"), false);
});
