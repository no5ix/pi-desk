import { createRoot } from "react-dom/client";
import { useState } from "react";
import { FileExplorer } from "@/components/FileExplorer";
import { I18nProvider } from "@/hooks/useI18n";

/**
 * The file list's search box with its "Names / Content" strip, as the panel mounts it.
 *
 * The strip is the section's first row: the switch, and under it the search that is on.
 * It used to take the panel header's control height (24px, 36px on a thumb) and sit flush
 * left, so the pair was taller than the field it switches and read as a label of the first
 * segment. The harness in `e2e/file-search-mode-strip.mjs` measures the strip's box against
 * the field's, in both pointer classes, from this real component — not from markup copied
 * out of `components/FileExplorer.tsx`.
 */
const ROOT = "/repo/app";

const entry = (path, isDir) => ({
  name: path.split("/").pop(),
  path,
  type: isDir ? "directory" : "file",
  isDir,
  size: isDir ? 0 : 12,
  modifiedAt: "2026-11-30T00:00:00.000Z",
  isSymlink: false,
  symlinkState: "inside",
});

const LISTINGS = {
  [ROOT]: [entry(`${ROOT}/src`, true), entry(`${ROOT}/notes.md`, false)],
  [`${ROOT}/src`]: [entry(`${ROOT}/src/a.ts`, false), entry(`${ROOT}/src/b.ts`, false)],
};

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});

window.fetch = async (input) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  if (url.pathname.startsWith("/api/files/")) {
    const type = url.searchParams.get("type");
    if (type === "list") {
      const dir = `/${url.pathname.slice("/api/files/".length).split("/").map(decodeURIComponent).join("/")}`;
      return json({ entries: LISTINGS[dir] ?? [] });
    }
    return json({ entries: [], ok: true });
  }
  if (url.pathname === "/api/files/ignore") return json({ ignored: [] });
  if (url.pathname === "/api/listings/ignored") return json([]);
  if (url.pathname === "/api/git/status") {
    return json({
      isGitRepository: true,
      repositoryRoot: ROOT,
      files: [{ filePath: "notes.md", status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" }],
      additions: 1,
      deletions: 0,
    });
  }
  return json({}, 4004);
};

function App() {
  const [open, setOpen] = useState(true);
  // The palette is the page's, decided by the harness in the served HTML (`?theme=`):
  // the strip's light rules are keyed on `html:not(.dark)`, and a root class flipped
  // after the tree mounted left the other palette's measured plate on screen.
  return (
    <I18nProvider>
      <div className="file-tree-panel" data-file-search-strip-page="true">
        <FileExplorer
          active={true}
          cwd={ROOT}
          onOpenFile={() => {}}
          onAtMention={() => {}}
          showHidden={false}
          changesCollapsed={true}
          onChangesCountChange={() => {}}
          gitPanelOpen={false}
          onGitPanelOpenChange={() => {}}
          fileSearchOpen={open}
          onFileSearchOpenChange={setOpen}
          searchRequest={null}
          onCompareAction={() => {}}
          compareSource={null}
          onCompareSourceChange={() => {}}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<App />);
