import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { TreeNode } = await jiti.import("./FileExplorer.tsx");
const { englishMessages } = await jiti.import("@/lib/i18n/locale-plugins.ts");
const { translateMessage } = await jiti.import("@/lib/i18n/format.ts");

const source = await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8");
const routeSource = await readFile(new URL("../app/api/files/[...path]/route.ts", import.meta.url), "utf8");
const t = (key, params) => translateMessage("en", key, { en: englishMessages }, params);

function renderNode(node, { open = true } = {}) {
  return renderToStaticMarkup(React.createElement(TreeNode, {
    node,
    depth: 0,
    cwd: "/hub",
    onOpenFile() {},
    expandedPaths: new Set(open ? [node.fullPath] : []),
    onToggleExpanded() {},
    highlightedPaths: new Set(),
    gitStatusByPath: new Map(),
    changedDirectoryPaths: new Set(),
    t,
  }));
}

const linkedNode = {
  name: "linked",
  fullPath: "/hub/linked",
  isDir: true,
  size: 0,
  children: [],
  loaded: false,
  outsideLinkTarget: "/elsewhere/project",
};

test("an expanded link that leaves the project names its target and offers to allow it", () => {
  const html = renderNode(linkedNode);
  assert.match(html, /Links to \/elsewhere\/project, outside this project/);
  assert.match(html, /<button type="button" title="Browse \/elsewhere\/project until Pi Web restarts[^"]*"[^>]*>Allow browsing<\/button>/);
  assert.doesNotMatch(html, />empty</);
});

test("a collapsed link that leaves the project is marked on its row", () => {
  const html = renderNode(linkedNode, { open: false });
  assert.match(html, /aria-label="Links to \/elsewhere\/project, outside this project"/);
  assert.doesNotMatch(html, /Allow browsing/);
});

test("ordinary directories render no link notice or empty placeholder", () => {
  const html = renderNode({ ...linkedNode, outsideLinkTarget: undefined, loaded: true });
  assert.doesNotMatch(html, /outside this project|Allow browsing/);
  assert.doesNotMatch(html, />empty</);
});

test("a folder that fails to load reports why instead of staying blank", () => {
  // Before #748 the failure was swallowed and the folder opened onto nothing.
  assert.doesNotMatch(source, /catch \{\s*\/\/ ignore\s*\}/);
  assert.match(source, /setLoadError\(errorMessage\(error\)\)/);
  assert.match(source, /\{loadError && \(\s*<div role="alert"/);
});

test("allowing a link sends the target the operator was shown", () => {
  assert.match(source, /\?type=allow-link`, \{\s*method: "POST",\s*headers: \{ "Content-Type": "application\/json" \},\s*body: JSON\.stringify\(\{ target \}\)/);
  assert.match(source, /await allowOutsideLink\(node\.fullPath, pendingLinkTarget\);/);
  // A pending link is never listed: the server would only refuse it.
  assert.match(source, /if \(next && !loaded && !pendingLinkTarget\) loadChildren\(\);/);
});

test("a link that encloses the project or home folder warns before allowing", () => {
  const html = renderNode({ ...linkedNode, outsideLinkTarget: "/", outsideLinkEncloses: true });
  assert.match(html, /That folder contains this project or your home folder\./);
  assert.match(html, /<button type="button"[^>]*aria-live="polite"[^>]*>Allow browsing<\/button>/);
  assert.doesNotMatch(renderNode(linkedNode), /contains this project/);
  assert.doesNotMatch(source, /window\.confirm/);
  assert.match(source, /setConfirmEnclosingLink\(true\)/);
  assert.match(source, /\{confirmEnclosingLink && \(\s*<span>\{t\("files\.allowEnclosingLinkConfirm"/);
});


test("opening a directory bypasses a possibly stale prefetched listing", () => {
  assert.ok(source.includes('fetchEntries(node.fullPath, true, { deadlineMessage: t("files.listTimeout") })'));
});

test("directory listing requests bypass the browser HTTP cache", () => {
  assert.match(source, /fetchWithDeadline\([\s\S]*?PANEL_READ_TIMEOUT_MS,\s*\{\s*cache: "no-store"\s*\}/);
  assert.match(routeSource, /entries: withOutsideLinkTargets\([\s\S]*?Cache-Control": "no-store, max-age=0"/);
});

test("the project-root refresh token reaches every expanded directory row", () => {
  const rootStart = source.indexOf("node={projectRootNode}");
  const rootEnd = source.indexOf("managedChildren", rootStart);
  assert.notEqual(rootStart, -1);
  assert.notEqual(rootEnd, -1);
  assert.ok(source.slice(rootStart, rootEnd).includes("refreshToken={refreshToken}"));
});

test("the file tree has no empty placeholder or success-notice banner", () => {
  assert.doesNotMatch(source, />\s*empty\s*</);
  assert.doesNotMatch(source, /file-tree-notice/);
  assert.ok(!source.includes("files.pathCopied") && !source.includes("files.relativePathCopied"));
});
