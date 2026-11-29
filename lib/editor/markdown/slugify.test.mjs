/**
 * Heading anchors.
 *
 * The cases are the reference extension's unit table
 * (`src/test/suite/unit/slugify.test.ts`), minus its `zola` mode (a wasm
 * transliterator this app does not ship). A TOC whose anchors do not match the
 * reader's viewer is a table of contents that does not work, so the table is the
 * specification.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { slugify, inlineToPlainText } = await import("./slugify.ts");

/** `[heading, expected]` per mode. */
const cases = {
  github: [
    ["foo _italic_ bar", "foo-italic-bar"],
    ["foo_foo_bar", "foo_foo_bar"],
    ["`a.b` c", "ab-c"],
    ["Via [remark-cli][]", "via-remark-cli"],
    ["1. not a list", "1-not-a-list"],
    ["1) not a list", "1-not-a-list"],
    ["$\\LaTeX equations$", "latex-equations"],
    ["Секция 1.1", "секция-11"],
    ["Section 中文", "section-中文"],
    ["Install & Setup", "install--setup"], // GitHub keeps both dashes: the ampersand leaves two spaces.
  ],
  gitlab: [
    ["foo _italic_ bar", "foo-italic-bar"],
    ["foo_foo_bar", "foo_foo_bar"],
    ["`a.b` c", "ab-c"],
    ["Via [remark-cli][]", "via-remark-cli"],
    ["1. not a list", "1-not-a-list"],
    ["A  +  B", "a-b"],
    ["1", "anchor-1"],
    ["Секция 1.1", "секция-11"],
    ["Section (Core only)", "section"],
  ],
  gitea: [
    ["foo _italic_ bar", "foo-italic-bar"],
    ["foo_foo_bar", "foo-foo-bar"],
    ["`a.b` c", "a-b-c"],
    ["Via [remark-cli][]", "via-remark-cli"],
    ["1. not a list", "1-not-a-list"],
    [":checkered_flag: with emoji shortname", "checkered-flag-with-emoji-shortname"],
    ["Секция 1.1", "секция-1-1"],
  ],
  vscode: [
    ["foo _italic_ bar", "foo-italic-bar"],
    ["`a.b` c", "ab-c"],
    ["Via [remark-cli][]", "via-remark-cli"],
    ["1. not a list", "1-not-a-list"],
  ],
  "bitbucket-cloud": [
    ["foo _italic_ bar", "markdown-header-foo-italic-bar"],
    ["Getting Started", "markdown-header-getting-started"],
  ],
  azureDevops: [
    ["Hi, there!!! without and index number", "hi%2C-there!!!-without-and-index-number"],
    ["Design & Process", "design-%26-process"],
    ["1. Hi, there!!!", "%31%2E%2D%68%69%2C%2D%74%68%65%72%65%21%21%21"],
  ],
};

for (const [mode, list] of Object.entries(cases)) {
  for (const [heading, expected] of list) {
    test(`(${mode}) ${heading} → ${expected}`, () => {
      assert.equal(slugify(heading, mode), expected);
    });
  }
}

test("the inline pass keeps the words a reader sees", () => {
  assert.equal(inlineToPlainText("foo _italic_ bar"), "foo italic bar");
  assert.equal(inlineToPlainText("foo_foo_bar"), "foo_foo_bar", "an intra-word underscore is not emphasis");
  assert.equal(inlineToPlainText("Install **now**"), "Install now");
  assert.equal(inlineToPlainText("`npm ci` runs"), "npm ci runs");
  assert.equal(inlineToPlainText("See [the guide](/docs/guide)"), "See the guide");
  assert.equal(inlineToPlainText("![logo](logo.png) here"), "logo here");
  assert.equal(inlineToPlainText("<b>Bold</b> tag"), "Bold tag");
  assert.equal(inlineToPlainText("100\\% sure"), "100% sure");
});
