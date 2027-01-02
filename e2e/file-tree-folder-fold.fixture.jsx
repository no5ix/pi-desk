import { createRoot } from "react-dom/client";
import { FileExplorer } from "@/components/FileExplorer";
import { I18nProvider } from "@/hooks/useI18n";

/**
 * The panel's File List on its own, for the folder fold.
 *
 * The tree answers every listing 40 ms late, because that is the ordinary shape of
 * a folder opening: the box starts at zero height with no rows, the rows land
 * mid-flight, and the fold has to follow them (the ResizeObserver net in
 * lib/sidebar-fold-motion.ts) instead of clipping them.
 *
 * What is measured, in `e2e/file-tree-folder-fold.mjs`:
 *  - an expansion that grows through real intermediate heights and releases to auto;
 *  - a collapse that shrinks with its rows mounted and unmounts them at zero;
 *  - a nested open subtree folding inside the one box of its parent;
 *  - reduced motion: the same state, with no motion.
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
  [`${ROOT}/src`]: [
    entry(`${ROOT}/src/a.ts`, false),
    entry(`${ROOT}/src/components`, true),
    entry(`${ROOT}/src/b.ts`, false),
  ],
  [`${ROOT}/src/components`]: [
    entry(`${ROOT}/src/components/one.tsx`, false),
    entry(`${ROOT}/src/components/two.tsx`, false),
  ],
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
      await new Promise((resolve) => setTimeout(resolve, 40));
      return json({ entries: LISTINGS[dir] ?? [] });
    }
    if (type === "allow-link") return json({ ok: true });
    return json({ entries: [] });
  }
  if (url.pathname === "/api/listings/ignored") return json([]);
  if (url.pathname === "/api/git/status") {
    return json({ isGitRepository: false, repositoryRoot: ROOT, files: [], additions: 0, deletions: 0 });
  }
  return json({}, 404);
};

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <FileExplorer
      active
      cwd={ROOT}
      onOpenFile={() => {}}
      onAtMention={() => {}}
      changesCollapsed={true}
      onChangesCountChange={() => {}}
      gitPanelOpen={false}
      onGitPanelOpenChange={() => {}}
      fileSearchOpen={false}
      onFileSearchOpenChange={() => {}}
      searchRequest={null}
      onCompareSelect={() => {}}
      onCompareWith={() => {}}
      compareSource={null}
      onCompareSourceChange={() => {}}
    />
  </I18nProvider>
);
