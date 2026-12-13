import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const menuSource = await readFile(new URL("./TopbarMoreMenu.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("the More menu is portaled to the body and keeps viewport-aware placement", () => {
  assert.match(menuSource, /pop\.mounted && pos && createPortal\(/);
  assert.match(menuSource, /document\.body/);
  assert.match(menuSource, /position: "fixed", zIndex: 700/);
  assert.match(menuSource, /useMenuPlacement\(pop\.mounted \? anchor : null, menuRef\)/);
  assert.match(menuSource, /placedPos\.top, left: placedPos\.left/);
  assert.match(menuSource, /setPos\(\{ top: rect\.bottom \+ 7, right: window\.innerWidth - rect\.right - 2 \}\)/);
});

test("outside-click containment covers both the trigger and the portaled menu", () => {
  assert.match(menuSource, /triggerRef\.current\?\.contains\(target\)/);
  assert.match(menuSource, /menuRef\.current\?\.contains\(target\)/);
});

test("opening the More menu does not update AppShell state", () => {
  assert.match(menuSource, /const \[open, setOpen\] = useState\(false\)/);
  assert.match(source, /<TopbarMoreMenu[\s\S]*?closeRef=\{topMoreCloseRef\}/);
  assert.doesNotMatch(source, /setTopMoreOpen|const \[topMoreOpen/);
  assert.match(source, /topMoreOpenRef\.current/);
});

test("the More trigger centres its dots in the box the touch rules give it", () => {
  const trigger = menuSource.match(/<button\s+className="native-toolbar-button app-topbar-more-trigger"[\s\S]*?<\/button>/);
  assert.ok(trigger, "the More trigger renders with its class");
  assert.ok(!/justifyContent/.test(trigger[0]), "the inline style leaves justify-content to the CSS rule");
  const rule = css.slice(css.indexOf(".app-topbar-more-trigger {"), css.indexOf("}", css.indexOf(".app-topbar-more-trigger {")));
  assert.ok(css.includes(".app-topbar-more-trigger {"), "the fork CSS centres the trigger");
  assert.match(rule, /justify-content: center;/);
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?\.app-topbar \.native-toolbar-button \{ min-width: 44px; min-height: 44px; \}/);
  assert.match(css, /@media \(max-width: 1120px\) \{[\s\S]*?\.app-topbar-actions \.native-toolbar-button \{\s*padding: 0 7px !important;/);
});

test("the More trigger's side pads are equal on every tier", () => {
  const stripped = css.replace(/\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\//g, "");
  const blocks = [...stripped.matchAll(/([^{}]*\.app-topbar-more-trigger[^{}]*)\{([^{}]*)\}/g)];
  assert.ok(blocks.length >= 2, "the trigger's pads are set in the base and compact tiers");
  for (const [, selector, body] of blocks) {
    const side = (key) => body.match(new RegExp(`${key}:\\s*([^;]+);`))?.[1]?.trim();
    const left = side("padding-left");
    const right = side("padding-right");
    if (!left && !right) continue;
    assert.ok(left && right, `a rule that moves the trigger's box names both pads: ${selector.trim()}`);
    assert.equal(left, right, `pads must be equal so the centred glyph stays centred: ${selector.trim()}`);
    assert.ok(!/\\npadding:\\s*[^;]+;/.test(body), `no padding shorthand on the trigger: ${selector.trim()}`);
  }
  assert.match(css, /@media \(pointer: fine\) \{\s*\.app-topbar-actions \{\s*margin-right: 4px;/);
  assert.match(css, /@media \(pointer: fine\) \{\s*\.app-topbar\[data-compact="true"\] \.app-topbar-actions \{\s*margin-right: 0px;/);
});

test("the dots stay an SVG, not text that rides the baseline", () => {
  const trigger = menuSource.match(/<button\s+className="native-toolbar-button app-topbar-more-trigger"[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.match(trigger, /<circle cx="5" cy="12" r="1\.65" \/>\s*<circle cx="12" cy="12" r="1\.65" \/>\s*<circle cx="19" cy="12" r="1\.65" \/>/);
  assert.ok(!/[·⋯…]/.test(trigger), "no text dots in the trigger");
});

test("the conversation header More menu uses a snappy entrance without an expensive blur", () => {
  const selector = ".native-popover.app-menu.app-topbar-more-menu:not(.is-closing) {";
  const menuRule = css.slice(css.indexOf(selector), css.indexOf("}", css.indexOf(selector)) + 1);
  assert.match(menuRule, /backdrop-filter:\s*none;/);
  assert.match(menuRule, /animation:\s*app-topbar-more-in 65ms/);
  assert.match(css, /@keyframes app-topbar-more-in/);
});
