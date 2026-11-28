// The Markdown heading levels the Edit panel paints. The rule is the document's
// own: an ATX heading carries its level, a fenced block's `#` is text, and a
// setext rule under text is a level 1.
import assert from "node:assert/strict"
import test from "node:test"

const { markdownHeadingLevels, markdownHeadingLevelsOfText } = await import("./markdown-headings.ts")

await test("the number of # is the level", () => {
  const levels = markdownHeadingLevels(["# one", "text", "## two", "### three", "###### six"])
  assert.equal(levels.get(1), 1)
  assert.equal(levels.get(2), undefined, "a line of prose is not a heading")
  assert.equal(levels.get(3), 2)
  assert.equal(levels.get(4), 3)
  assert.equal(levels.get(5), 6)
})

await test("a heading needs its space, and seven # is not a heading", () => {
  const levels = markdownHeadingLevels(["#no-space", "####### seven", "# heading", "#"])
  assert.equal(levels.get(1), undefined, "a bare word beginning with # is prose")
  assert.equal(levels.get(2), undefined, "seven # is text")
  assert.equal(levels.get(3), 1)
  assert.equal(levels.get(4), 1, "a bare `#` is a heading with no text")
})

await test("the # may be indented up to three spaces, and a code block's four is not a heading", () => {
  const levels = markdownHeadingLevels(["   # three spaces", "    # four spaces is a code block"])
  assert.equal(levels.get(1), 1)
  assert.equal(levels.get(2), undefined)
})

await test("a # inside a fenced block is text, in both fence styles", () => {
  const levels = markdownHeadingLevelsOfText([
    "# Title",
    "```bash",
    "# a shell comment",
    "npm ci",
    "```",
    "## After the fence",
    "~~~",
    "# inside a tilde fence",
    "~~~",
    "### After the tilde fence",
  ].join("\n"))
  assert.equal(levels.get(1), 1)
  assert.equal(levels.get(3), undefined, "the fence's own comment is not a heading")
  assert.equal(levels.get(6), 2)
  assert.equal(levels.get(8), undefined)
  assert.equal(levels.get(10), 3)
})

await test("an unclosed fence keeps the rest of the document as text", () => {
  const levels = markdownHeadingLevelsOfText("```js\n# not a heading\n## nor this")
  assert.equal(levels.size, 0)
})

await test("a setext rule under text is a level 1, and a bare rule is nothing", () => {
  const levels = markdownHeadingLevels(["Title", "=====", "", "---", "====="])
  assert.equal(levels.get(1), 1)
  assert.equal(levels.get(2), 1)
  assert.equal(levels.get(5), undefined, "a rule under a blank line heads nothing")
})
