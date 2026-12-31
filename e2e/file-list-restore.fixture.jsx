import { createRoot } from "react-dom/client";
import { useState } from "react";
import { FileExplorer } from "@/components/FileExplorer";
import { AppNoticeShelf } from "@/components/AppNoticeShelf";
import { I18nProvider } from "@/hooks/useI18n";
import { directoryCache } from "@/lib/file-listing-cache";

/**
 * The panel's File List, on its own, with the folder answered by this fixture.
 *
 * The list is the panel's oldest control and the reload that emptied it is the
 * reason this page exists: the tree's root listing was cancelled by the tree's own
 * re-activation, and the panel came back showing "No files found" for a folder it
 * had listed a second ago. The race needs a request that is still in the air when
 * the second mount asks, so every listing here takes 80 ms.
 *
 * What is measured, in `e2e/file-list-restore.mjs`:
 *  - the folder's own row, the project the list is about, as the first row;
 *  - a remount that lands mid-request, and the rows that answer it;
 *  - the ignored folder's mark, in the accessible name and not in the row's text;
 *  - the right-click, on a row, opening the row's own menu.
 */
const ROOT = "/repo/app";

const entry = (path, isDir, extra = {}) => ({
  name: path.split("/").pop(),
  path,
  type: isDir ? "directory" : "file",
  isDir,
  size: isDir ? 0 : 12,
  modifiedAt: "2026-11-30T00:00:00.000Z",
  isSymlink: false,
  symlinkState: "inside",
  ...extra,
});

const LISTINGS = {
  [ROOT]: [
    entry(`${ROOT}/src`, true),
    entry(`${ROOT}/notes.md`, false),
    // The server marks the entry's reason on the listing (`FileTreeHiddenReason`),
    // and the row carries the mark for it.
    entry(`${ROOT}/build`, true, { hidden: "ignored" }),
  ],
  [`${ROOT}/src`]: [entry(`${ROOT}/src/a.ts`, false), entry(`${ROOT}/src/b.ts`, false)],
  [`${ROOT}/build`]: [entry(`${ROOT}/build/app.js`, false)],
};

/** Every listing the tree asked the server for, in order. */
window.__listings = [];
window.__reset = () => {
  window.__listings = [];
  directoryCache.resetStats();
};
// The tree's own cache, measured: what it saved and what it asked for is the
// difference between a panel that reopens from a photograph and one that pays a
// directory read plus a git check-ignore for a folder it listed a second ago.
window.__cache = () => directoryCache.stats();
window.__clearCache = () => directoryCache.clear();

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});

window.fetch = async (input) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  if (url.pathname.startsWith("/api/files/")) {
    const type = url.searchParams.get("type");
    if (type === "list") {
      // The route's parameter is the path in segments, each one encoded. Put it
      // back the way the route does, so the fixture answers the folder asked for.
      const dir = `/${url.pathname.slice("/api/files/".length).split("/").map(decodeURIComponent).join("/")}`;
      window.__listings.push(dir);
      // A directory read plus git check-ignore is not free; the tree's cancel race
      // only exists while the answer is in the air.
      await new Promise((resolve) => setTimeout(resolve, 80));
      return json({ entries: LISTINGS[dir] ?? [] });
    }
    if (type === "allow-link") return json({ ok: true });
    if (type === "upload-check") return json({ ok: true, entries: [] });
    return json({ entries: [] });
  }
  if (url.pathname === "/api/files/ignore") return json({ ignored: [`${ROOT}/build`] });
  if (url.pathname === "/api/listings/ignored") return json([]);
  if (url.pathname === "/api/git/status") {
    return json({
      isGitRepository: true,
      repositoryRoot: ROOT,
      // `GitFileStatus` (lib/git-types.ts): the path relative to the repository,
      // the kind, and the two status letters git printed.
      files: [{ filePath: "notes.md", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 1,
      deletions: 0,
    });
  }
  return json({}, 404);
};

function Panel({ generation, active }) {
  return (
    <FileExplorer
      key={`tree-${generation}`}
      active={active}
      cwd={ROOT}
      onOpenFile={() => {}}
      onAtMention={() => {}}
      // Restated after the merge: `showHidden` is not a prop of components/FileExplorer.tsx any
      // more — the tree's excluded mark rides on the listing entry (`hidden: "ignored"`), which the
      // fetch stub below answers, so the harness asks for nothing.
      // The explorer swaps between the change list and the folders: with changes
      // expanded it shows the changes. The list under test is the folder tree, so
      // the changes ride collapsed, as the shell keeps them.
      changesCollapsed={true}
      onChangesCountChange={() => {}}
      gitPanelOpen={false}
      onGitPanelOpenChange={() => {}}
      fileSearchOpen={false}
      onFileSearchOpenChange={() => {}}
      searchRequest={null}
      // Restated after the merge: the row's comparison is the shell's workflow, so Props asks for
      // two presses — "Select for Compare" (`onCompareSelect`) and "Compare with X"
      // (`onCompareWith`). The single `onCompareAction` this fixture used to hand over is not a
      // prop any more; with the two presses absent the row's compare rows render disabled
      // (components/FileExplorer.tsx `buildRowMenu`), which is not the contract a live tree runs on.
      onCompareSelect={() => {}}
      onCompareWith={() => {}}
      compareSource={null}
      onCompareSourceChange={() => {}}
    />
  );
}

function App() {
  const [generation, setGeneration] = useState(0);
  const [active, setActive] = useState(true);
  window.__remount = (nextActive = true) => {
    // The panel's reload: the tree is unmounted and mounted again, with the same
    // folder, while the folder's listing is still in the air.
    setActive(false);
    setGeneration((value) => value + 1);
    setActive(nextActive);
  };
  window.__setActive = (value) => setActive(value);
  return (
    <I18nProvider>
      {/* Tall enough that the changes section above the tree does not push the rows
          out of the viewport: the harness measures the rows, not the scroll. */}
      <div style={{ width: "320px", height: "1600px", display: "flex", flexDirection: "column" }}>
        <Panel generation={generation} active={active} />
        {/* The shelf the tree's actions report to; the rows a menu pushes land here. */}
        <AppNoticeShelf />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<App />);
