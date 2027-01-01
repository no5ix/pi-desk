import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultFileDisplayModeForPath,
  enabledFileDisplayMode,
  fallbackFileDisplayMode,
  isFileDisplayModeEnabled,
  offeredFileDisplayModes,
  resolveFileViewerHost,
  resolveInitialFileDisplayMode,
  resolveInitialWrapLines,
} from "./file-viewer-state.ts";

test("a restored display mode wins over a stale open hint", () => {
  const state = {
    displayMode: "preview",
    displayModePicked: true,
    wrapLines: true,
    scrollTop: 80,
    scrollLeft: 0,
  };

  assert.equal(resolveInitialFileDisplayMode(state, "diff"), "preview");
});

test("a restored mode the reader never picked does not outrank the shell's default", () => {
  // A tab record written by the viewer carries the mode it was showing, which may be the
  // shell's default and not the reader's choice. Treated as a choice it would outlive the
  // default and keep every file the reader ever touched in the old view.
  const reported = { displayMode: "source", displayModePicked: false, wrapLines: true, scrollTop: 0, scrollLeft: 0 };
  assert.equal(resolveInitialFileDisplayMode(reported, undefined, "/repo/AGENTS.md", "desktop"), "edit",
    "a record that only reports the mode answers the shell's default again");
  assert.equal(resolveInitialFileDisplayMode(reported, "preview", "/repo/AGENTS.md", "desktop"), "preview",
    "an open hint still beats an unpicked record, as it always did");
  const picked = { ...reported, displayModePicked: true };
  // A picked view the app no longer offers (the Source view is switched off) answers
  // the shell's default, the same rule that lets a moved default reach an old tab.
  assert.equal(resolveInitialFileDisplayMode(picked, undefined, "/repo/AGENTS.md", "desktop"), "edit",
    "a picked view that is switched off answers the shell's default");
});

test("the shell is a computer when the pointer is precise, a phone when it is a finger", () => {
  assert.equal(resolveFileViewerHost({ tauriDesktop: true, coarsePointer: true }), "desktop",
    "the desktop app is a computer even behind a touchscreen");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: false }), "desktop",
    "a browser on a computer is the same shell: its file panel is an editor");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: true }), "web",
    "a finger is a phone, and a phone opens a file to read it");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: undefined }), "web",
    "unmeasured (a server render) takes the read view, and the client's first render answers again");
  assert.equal(resolveFileViewerHost(), "web", "no facts at all is the read view");
});

test("the open hint is used only before viewer state has been saved", () => {
  assert.equal(resolveInitialFileDisplayMode(undefined, "diff"), "diff");
  // The read view is switched off, so a document with no path is the buffer the reader writes.
  assert.equal(resolveInitialFileDisplayMode(), "edit");
});

test("markdown and html open on their preview without a restored mode or hint", () => {
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/notes.MDX"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/page.html"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/page.htm"), "preview");
  // The Source view is switched off, so a text file the editor can hold opens in
  // the editor instead of the read view.
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/notes.markdown"), "edit");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/index.ts"), "edit");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/Makefile"), "edit");
});

test("a restored mode and an open hint still win over the path default", () => {
  const state = {
    displayMode: "source",
    displayModePicked: true,
    wrapLines: false,
    scrollTop: 0,
    scrollLeft: 0,
  };

  // A picked Source view is switched off, so the path default (preview for a
  // markdown file on the web) answers instead.
  assert.equal(resolveInitialFileDisplayMode(state, undefined, "/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, "diff", "/repo/AGENTS.md"), "diff");
});

test("a CSV or TSV file opens as its table (F1)", () => {
  assert.equal(defaultFileDisplayModeForPath("/repo/data/sales.csv"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/data/regions.TSV"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts"), "edit"); // Source view is switched off
});

test("the desktop app opens every file in the editor; the web app opens it to be read", () => {
  // Desktop: the editor is the first view, whatever the file's kind — a prose file
  // and a source file open the same way, because the shell is an editor.
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/Makefile", "desktop"), "edit");
  // Even a file the editor cannot hold is *asked for* in the editor: the viewer's
  // `effectiveDisplayMode` answers the file's own offered view once the read endpoint
  // reports bytes, and the body paints the bytes card; that fallback is pinned by
  // `components/FileViewer.state.test.mjs`. The rule here is the shell's, so it does not
  // consult the extension at all.
  assert.equal(defaultFileDisplayModeForPath("/repo/assets/logo.png", "desktop"), "edit");
  assert.equal(defaultFileDisplayModeForPath(undefined, "desktop"), "edit");
  // Web: the rendered document where the viewer has one, the source where it does not.
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md", "web"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/data/sales.csv", "web"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts", "web"), "edit"); // Source view is switched off
  // The web default is the app's default, so an omitted host is "web".
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(undefined, undefined, "/repo/src/app.ts", "desktop"), "edit");
});

test("the Source view is switched off, and no rule of this module answers it", () => {
  // One gate (`isFileDisplayModeEnabled`), asked by every rule that names the view a tab
  // shows: the shell's default, the fallback of a view that went away, the view a restored
  // record and an open hint name, and the menu's rows. A tab that lands in `Source` on a
  // reload is a rule that skipped it.
  assert.equal(isFileDisplayModeEnabled("source"), false, "the switch is off");
  assert.equal(isFileDisplayModeEnabled("preview"), true);
  assert.equal(isFileDisplayModeEnabled("edit"), true);
  assert.equal(isFileDisplayModeEnabled("diff"), true);

  for (const host of ["desktop", "web"]) {
    for (const filePath of ["/repo/src/app.ts", "/repo/AGENTS.md", "/repo/assets/logo.png", "/repo/data/sales.csv", undefined]) {
      assert.notEqual(defaultFileDisplayModeForPath(filePath, host), "source", `the shell's default for ${filePath} on ${host}`);
    }
  }

  // A fallback is a view the app shows. A file with nothing offered at all (bytes the
  // editor cannot hold, nothing to preview) keeps the card the body paints for it, and the
  // mode names a view the app has not taken away.
  assert.equal(fallbackFileDisplayMode([]), "preview", "no offered view at all");
  assert.equal(fallbackFileDisplayMode(["source"]), "preview", "the switched-off view is not an offer");
  assert.equal(fallbackFileDisplayMode(["source", "edit"]), "edit", "the switched-off view is never first");
  assert.equal(fallbackFileDisplayMode(["source", "preview", "diff"]), "preview");
  assert.equal(fallbackFileDisplayMode(["preview", "edit"]), "preview");
  assert.equal(fallbackFileDisplayMode(["edit"]), "edit");

  // The gate the viewer's own writer of the mode asks.
  assert.equal(enabledFileDisplayMode("source"), "preview");
  assert.equal(enabledFileDisplayMode("source", "edit"), "edit");
  assert.equal(enabledFileDisplayMode("diff", "source"), "diff");
  assert.deepEqual(offeredFileDisplayModes(["source", "preview", "diff", "edit"]), ["preview", "diff", "edit"]);

  // A record and an open hint that both name the switched-off view: the file's own default
  // answers, and it is never the view the record asked for.
  const stored = { displayMode: "source", displayModePicked: true, wrapLines: true, scrollTop: 0, scrollLeft: 0 };
  assert.notEqual(resolveInitialFileDisplayMode(stored, "source", "/repo/assets/logo.png", "web"), "source",
    "a stored record cannot bring the read view back");
  assert.notEqual(resolveInitialFileDisplayMode(undefined, "source", "/repo/assets/logo.png", "web"), "source",
    "an open hint cannot ask for it either");
  assert.notEqual(resolveInitialFileDisplayMode(stored, "source", "/repo/assets/logo.png", "desktop"), "source");
});

test("prose wraps by default, code and logs keep their columns, a saved choice wins (F3)", () => {
  assert.equal(resolveInitialWrapLines(undefined, "/repo/README.md"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/notes.txt"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/src/app.ts"), false);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/server.log"), false);
  assert.equal(resolveInitialWrapLines({ wrapLines: false }, "/repo/README.md"), false);
});
