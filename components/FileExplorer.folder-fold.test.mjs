import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const css = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("a file-tree folder's children box is a fold, on the branch panel's engine (sidebar-fold-motion)", () => {
  // The same measured-height engine the branch panel's group folders animate.
  assert.match(source, /import \{ applySidebarFold, SIDEBAR_FOLD_SETTLE_MS \} from "@\/lib\/sidebar-fold-motion";/);
  // The box mounts open, closes to zero, and the closing rows stay mounted.
  assert.match(source, /\{node\.isDir && \(open \|\| fold\.closing\) && !pendingLinkTarget && \(\s*<div\s*className="file-tree-children"\s*data-fold=\{open \? "opening" : "closing"\}/);
  // The transition starts from the live state (opening plays from 0, closing
  // from the box's height) and the rows unmount at the end of the motion.
  assert.match(source, /applySidebarFold\(element, \{\s*closed: !open,\s*animateOpen: fold\.opening,\s*onSettled: fold\.settle,\s*\}\);/);
  // The changes tree folds the same way: its folder is a component of its own
  // (hooks per folder, never a render loop) with the same box wiring.
  assert.match(source, /function ChangesFolderNode\(\{/);
  assert.match(source, /const open = !collapsedPaths\.has\(node\.path\);\s*const fold = useFolderFold\(open\);/);
  assert.match(source, /\{\(open \|\| fold\.closing\) && \(\s*<div\s*className="file-tree-children"\s*data-fold=\{open \? "opening" : "closing"\}/);
  // Both fold boxes, in both trees.
  assert.equal(source.split('className="file-tree-children"').length - 1, 2);
  assert.equal(source.split("applySidebarFold(element, {").length - 1, 2);
});

test("the fold's state is decided during render and the closing rows have a safety net", () => {
  // One render-phase step per toggle: the closing rows mount in the commit
  // that collapsed them, and an opening of a box that mounted open never plays.
  assert.match(source, /if \(fold\.from !== open\) \{\s*setFold\(\{ from: open, closing: !open, opening: open \}\);\s*\}/);
  // settle releases only a closing box, and a transition that never reports
  // (hidden panel, background tab) lands on the module's own net.
  assert.match(source, /setFold\(\(prev\) => \(prev\.closing \? \{ \.\.\.prev, closing: false \} : prev\)\)/);
  assert.match(source, /const timer = setTimeout\(settle, SIDEBAR_FOLD_SETTLE_MS\);/);
});

test("the folder chevrons turn on the fold's curve, not faster than the box", () => {
  // A chevron on --dur-fast snaps back while the box is still shrinking.
  const chevrons = source.match(/transform: open \? "rotate\(90deg\)" : "none", transition: "transform ([^"]+)"/g) ?? [];
  assert.equal(chevrons.length, 2);
  for (const chevron of chevrons) {
    assert.match(chevron, /transform var\(--dur-fold\) var\(--ease-fold\)/);
  }
  assert.doesNotMatch(source, /transition: "transform 0\.1s"/);
});

test("the fold CSS exists for the box in both directions, with reduced motion honored", () => {
  assert.match(css, /\.file-tree-children\[data-fold="opening"\],\s*\.file-tree-children\[data-fold="closing"\] \{\s*overflow: hidden;\s*transition:\s*height var\(--dur-fold\) var\(--ease-fold\),/);
  assert.match(css, /\.file-tree-children\[data-fold="closing"\] \{\s*pointer-events: none;\s*\}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\/\* [^*]+ \*\/\s*\.file-tree-children\[data-fold\] \{ transition: none; \}/);
});
