import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// A shelf row's words never print under its presses.
//
// The Stash and Idea Shelf rows lay their head out as `message  meta  Unshelve  Delete`,
// and the meta is shrinkable so a thirty-character branch name does not push the stash
// message into a stub. `min-width: 0` made that shrink limitless: a real stash message is
// a paragraph, so the meta box fell to ~17px while its own content needed ~133px, and a
// flex box with visible overflow paints what does not fit **outside** itself. The age
// `3d` walked out of its box and printed over the Unshelve glyph — measured on the live
// panel with the row that produced the report: 8.5px inside the button's box at the
// panel's 487px head, 14.5px outside the meta's box, at every width from 480px down to
// 200px (8.4 to 20.4px of overlap).
//
// `min-width: min-content` is the floor. The chip is capped at 16ch and the age is its
// own width, so the floor is the meta's real content and the message — which keeps
// `min-width: 0` and an ellipsis — absorbs the whole shrink. Measured with the floor, on
// the same 15 rows: the date ends 6px clear of the Unshelve plate (the head's own gap) and
// nothing spills, from the 487px head down to a 200px one; the Idea Shelf's single-child
// meta is 21px, exactly its content.

const css = (await readFile(new URL("./native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped} \\{`, "gm");
  for (let start = re.exec(css); start; start = re.exec(css)) {
    const from = Math.max(css.lastIndexOf("}", start.index) + 1, css.lastIndexOf("*/", start.index) + 2);
    if (css.slice(from, start.index).includes(",")) continue;
    const open = start.index + start[0].length;
    const close = css.indexOf("}", open);
    assert.notEqual(close, -1, `${selector}'s rule is closed`);
    return css.slice(open, close);
  }
  return assert.fail(`the sheet styles ${selector} as a rule of its own`);
}

const declarations = (selector) =>
  ruleBody(selector)
    .replace(/\/\*[^]*?\*\//g, "")
    .split(";")
    .map((d) => d.trim().replace(/\s+/g, " "))
    .filter(Boolean);

const declaration = (selector, property) =>
  declarations(selector).find((d) => d.startsWith(`${property}:`)) ?? null;

test("the shelf row's meta is floored at its own content", () => {
  const meta = declarations(".git-shelf-meta");
  assert.equal(declaration(".git-shelf-meta", "min-width"), "min-width: min-content",
    "the meta shrinks, but never below the words it carries — a box narrower than its text paints the age over the Unshelve press");
  assert.ok(!meta.some((d) => /^min-width:\s*0;?$/.test(d)), "no second min-width: 0 in the rule");
  assert.equal(declaration(".git-shelf-meta", "flex"), "flex: 0 1 auto", "the pair stays shrinkable, so a long branch name never owns the head");
  assert.equal(declaration(".git-shelf-meta", "white-space"), "white-space: nowrap", "the meta is one line, so its min-content is the pair's width, not one word");
});

test("the shelf row's short end is the message, and the chip is the elastic word", () => {
  assert.equal(declaration(".git-shelf-message", "min-width"), "min-width: 0", "the message gives the width first, with its ellipsis");
  assert.equal(declaration(".git-shelf-message", "text-overflow"), "text-overflow: ellipsis");
  assert.equal(declaration(".git-shelf-branch", "min-width"), "min-width: 0", "the chip is the part of the meta that gives inside the floor");
  assert.equal(declaration(".git-shelf-branch", "overflow"), "overflow: hidden");
  assert.equal(declaration(".git-shelf-branch", "text-overflow"), "text-overflow: ellipsis");
});
