import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../../components/git/log/LogPanel.tsx", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");

test("the commits graph defers width state updates during the File List fold", () => {
  assert.match(source, /if \(fileTreePanel\?\.hasAttribute\("data-fold"\)\) return;/,
    "intermediate File List fold widths must not trigger React renders");
  assert.match(source, /const onFileTreeFoldEnd = \(event: Event\) => \{[\s\S]*?propertyName !== "width"[\s\S]*?readWidth\(\);/,
    "the graph reads the final width once the File List width transition lands");
  assert.match(source, /element\.ownerDocument\.addEventListener\("transitionend", onFileTreeFoldEnd, true\);/,
    "the fold completion is observed even though the File List is a sibling");
  assert.match(source, /removeEventListener\("transitionend", onFileTreeFoldEnd, true\);/,
    "the document listener is cleaned up with the observer");
});

test("ordinary Git split and window resizes still update the graph width", () => {
  const observerStart = source.indexOf("const observer = new ResizeObserver");
  const observerEnd = source.indexOf("observer.observe(element)", observerStart);
  const observer = source.slice(observerStart, observerEnd);
  assert.match(observer, /setPanelWidth\(\(current\) => \(current === width \? current : width\)\);/,
    "outside a File List fold, ResizeObserver continues to update the graph immediately");
  assert.match(source, /const width = entries\[0\]\?\.contentRect\.width \?\? element\.clientWidth;/,
    "the observer uses the live measured width, not a stale stored value");
});
