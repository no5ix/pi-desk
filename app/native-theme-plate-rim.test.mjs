import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The rim a floating plate's top edge wears, asked through one token.
//
// A dark plate whose tone is the page's tone has no top edge: `--notice-bg` is the page's
// near-black a shade deeper, and the settings panel is `--bg` with `border: 0` (upstream's
// hairline was removed by request). A black drop shadow falls *below* a plate, so it says
// nothing about where the plate starts, and the object reads as a smudge with a soft
// bottom. The fix is one `inset 0 1px 0 rgba(255,255,255,.07)` layer, which follows the
// plate's own radius and so dies out at the corners.
//
// The notice invented it as a literal inside `--shadow-notice`. That left the settings
// panel — the largest dark plate in the app, and the only dialog with no border — edge-less
// while its banners were rimmed, and it left the number where a component could copy it.
// So the rim is a token, `--plate-rim`, and the banner and the dialog both end their
// shadow with it.
//
// What this pins:
//   1. `--plate-rim` is declared in **every** theme. The light value is a transparent
//      inset layer, not an omission: a `var()` that resolves to nothing makes the whole
//      `box-shadow` declaration invalid at computed-value time, so a shadow token ending
//      in a dark-only `var(--plate-rim)` would drop a banner's *elevation* in the light
//      theme, not just its rim.
//   2. Every `--shadow-notice` and `--shadow-dialog` asks for the rim, in both themes, and
//      writes no `inset` of its own (one rim per plate).
//   3. The dark rim is the notice's 7% white; the light rim paints nothing.
//   4. The settings surface takes the dialog token and has no border, and Settings paints
//      no shadow inline.

const css = (await readFile(new URL("./native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const settingsPanel = (await readFile(new URL("../components/SettingsPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
// Comments carry this sheet's reasoning, and they mention token names in prose
// ("one layer under `--shadow-dialog`"). Strip them so a search finds declarations,
// not sentences.
const sheet = css.replace(/\/\*[\s\S]*?\*\//g, "");

/** Every block that declares `--name`, in source order, as `{ selector, body }`.
 *  A theme block is found by walking back from the declaration to the nearest `{` (tokens
 *  are never nested) and brace-counting forward to its `}`. The selector is the text
 *  between the block's `{` and the previous block's `}`. */
function blocksDeclaring(name) {
  const found = [];
  for (let at = sheet.indexOf(`\n  --${name}:`); at !== -1; at = sheet.indexOf(`\n  --${name}:`, at + 1)) {
    const open = sheet.lastIndexOf("{", at);
    assert.notEqual(open, -1, `the block declaring --${name} opens`);
    let depth = 0;
    let close = -1;
    for (let i = open; i < sheet.length; i += 1) {
      if (sheet[i] === "{") depth += 1;
      else if (sheet[i] === "}") {
        depth -= 1;
        if (depth === 0) { close = i; break; }
      }
    }
    assert.notEqual(close, -1, `the block declaring --${name} is closed`);
    found.push({
      selector: sheet.slice(sheet.lastIndexOf("}", open) + 1, open).trim().replace(/\s+/g, " "),
      body: sheet.slice(open + 1, close),
    });
  }
  return found;
}

/** The declared value of `--name` inside one block, whitespace collapsed. */
function valueIn(block, name) {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block.body);
  return match ? match[1].replace(/\s+/g, " ").trim() : null;
}

test("every theme declares --plate-rim as a complete shadow layer", () => {
  const blocks = blocksDeclaring("plate-rim");
  const selectors = blocks.map((block) => block.selector);
  assert.ok(selectors.includes(":root"), `the base theme declares --plate-rim (${JSON.stringify(selectors)})`);
  assert.ok(selectors.includes("html.dark"), `the dark theme declares --plate-rim (${JSON.stringify(selectors)})`);
  for (const block of blocks) {
    assert.match(
      valueIn(block, "plate-rim"),
      /^inset 0 1px 0 rgba\(/,
      `${block.selector}'s --plate-rim is a full inset layer, so var(--plate-rim) can never resolve to nothing`,
    );
  }
});

test("the banner and the dialog token end with the rim, in every theme", () => {
  for (const name of ["shadow-notice", "shadow-dialog"]) {
    const blocks = blocksDeclaring(name);
    assert.ok(blocks.length >= 2, `--${name} is declared in both themes (${blocks.length} blocks)`);
    for (const block of blocks) {
      const value = valueIn(block, name);
      assert.match(value, /var\(--plate-rim\)$/, `--${name} in ${block.selector} ends with var(--plate-rim)`);
      // A rim asked through the var must not also be written next to it: one rim per plate.
      assert.doesNotMatch(value, /inset/, `--${name} in ${block.selector} writes no inset layer of its own`);
    }
  }
});

test("the dark rim is the notice's 7% white and the light rim paints nothing", () => {
  const [base] = blocksDeclaring("plate-rim");
  const dark = blocksDeclaring("plate-rim").find((block) => block.selector === "html.dark");
  assert.match(valueIn(base, "plate-rim"), /rgba\(255, 255, 255, 0\)$/, "the light rim is transparent");
  assert.match(valueIn(dark, "plate-rim"), /rgba\(255, 255, 255, 0\.07\)$/, "the dark rim is 7% white");
});

test("the settings surface wears the dialog token, and Settings paints no shadow inline", () => {
  // More than one rule styles the surface (a phone block sizes it, the shared block
  // plates it), so the claim is about the set: some rule gives it the token, and no rule
  // for it writes a shadow of its own.
  const rules = [...sheet.matchAll(/^\.settings-dialog-surface \{([\s\S]*?)\n\}/gm)].map((m) => m[1]);
  assert.ok(rules.length >= 1, "the sheet styles .settings-dialog-surface as a rule of its own");
  assert.ok(
    rules.some((body) => /box-shadow:\s*var\(--shadow-dialog\);/.test(body)),
    "the settings plate takes the dialog token",
  );
  for (const body of rules) {
    // Every shadow the surface's own rules declare is the token, and only it. A lookahead
    // after `\s*` would backtrack to the zero-width match and call the token "by hand",
    // so the shadow texts are read out and compared.
    for (const shadow of body.match(/box-shadow:[^;]+;/g) ?? []) {
      assert.equal(shadow.replace(/\s+/g, " "), "box-shadow: var(--shadow-dialog);", "no rule writes the settings plate's shadow by hand");
    }
  }
  assert.ok(
    rules.some((body) => /border:\s*0;/.test(body)),
    "the settings plate has no border, which is why the rim is load-bearing",
  );
  // The plate's shadow comes from the sheet, never from the element: the surface's own
  // tag carries no `style`. (SettingsPanel does write an inline shadow — the phone's
  // section picker slides in with a `-12px 0 24px` wash beside its `translateX`. That is a
  // moving panel's shadow on another element, not this plate's elevation, so the pin is
  // scoped to the tag, not to the file.)
  const tag = new RegExp(`<(?<tag>div\\s[^>]*className=\{\`settings-dialog-surface[^>]*>)`).exec(settingsPanel)?.groups?.tag;
  assert.ok(tag, "SettingsPanel renders .settings-dialog-surface as a plain element");
  assert.doesNotMatch(tag, /\bstyle=/, "the settings plate's shadow is not set inline");
});
