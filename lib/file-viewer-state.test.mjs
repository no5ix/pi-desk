import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultFileDisplayModeForPath,
  fallbackFileDisplayMode,
  isFileViewerDisplayMode,
  resolveFileViewerHost,
  resolveInitialFileDisplayMode,
  resolveInitialWrapLines,
} from "./file-viewer-state.ts";

test("renderable documents and download-only files default to Preview; editable text defaults to Edit", () => {
  assert.equal(defaultFileDisplayModeForPath("/repo/AGENTS.md"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/notes.MDX"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/page.html"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/data.csv"), "preview");
  assert.equal(defaultFileDisplayModeForPath("/repo/src/app.ts"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/Makefile"), "edit");
  assert.equal(defaultFileDisplayModeForPath("/repo/assets/logo.png"), "preview");
  assert.equal(defaultFileDisplayModeForPath(undefined), "edit");
});

test("desktop files always default to Edit", () => {
  for (const filePath of ["/repo/AGENTS.md", "/repo/src/app.ts", "/repo/assets/logo.png", undefined]) {
    assert.equal(defaultFileDisplayModeForPath(filePath, "desktop"), "edit");
  }
});

test("the host is resolved from desktop status and pointer precision", () => {
  assert.equal(resolveFileViewerHost({ tauriDesktop: true, coarsePointer: true }), "desktop");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: false }), "desktop");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: true }), "web");
  assert.equal(resolveFileViewerHost({ tauriDesktop: false, coarsePointer: undefined }), "web");
  assert.equal(resolveFileViewerHost(), "web");
});

test("a picked restored mode wins, but an unpicked default does not outrank the current default", () => {
  const unpicked = { displayMode: "edit", displayModePicked: false, scrollTop: 0, scrollLeft: 0 };
  assert.equal(resolveInitialFileDisplayMode(unpicked, "diff", "/repo/AGENTS.md"), "diff");
  assert.equal(resolveInitialFileDisplayMode(unpicked, undefined, "/repo/AGENTS.md"), "preview");

  const picked = { ...unpicked, displayMode: "edit", displayModePicked: true };
  assert.equal(resolveInitialFileDisplayMode(picked, "diff", "/repo/AGENTS.md"), "edit");
});

test("legacy persisted Source values are ignored without preserving a false choice", () => {
  const legacy = { displayMode: "source", displayModePicked: true, scrollTop: 0, scrollLeft: 0 };
  assert.equal(isFileViewerDisplayMode("source"), false);
  assert.equal(isFileViewerDisplayMode("preview"), true);
  assert.equal(isFileViewerDisplayMode("diff"), true);
  assert.equal(isFileViewerDisplayMode("edit"), true);
  assert.equal(resolveInitialFileDisplayMode(legacy, undefined, "/repo/AGENTS.md"), "preview");
  assert.equal(resolveInitialFileDisplayMode(legacy, undefined, "/repo/src/app.ts"), "edit");
  assert.equal(resolveInitialFileDisplayMode(undefined, "source", "/repo/AGENTS.md"), "preview");
});

test("fallback picks the first available view and has a safe empty fallback", () => {
  assert.equal(fallbackFileDisplayMode(["diff", "edit"]), "diff");
  assert.equal(fallbackFileDisplayMode(["edit"]), "edit");
  assert.equal(fallbackFileDisplayMode([]), "preview");
});

test("prose wraps by default, code and logs keep their columns, and a saved choice wins", () => {
  assert.equal(resolveInitialWrapLines(undefined, "/repo/README.md"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/notes.txt"), true);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/src/app.ts"), false);
  assert.equal(resolveInitialWrapLines(undefined, "/repo/server.log"), false);
  assert.equal(resolveInitialWrapLines({ wrapLines: false }, "/repo/README.md"), false);
});
