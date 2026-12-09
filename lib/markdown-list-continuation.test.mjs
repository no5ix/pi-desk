import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { getMarkdownListContinuation } = await createJiti(import.meta.url).import("./markdown-list-continuation.ts");

// "|" marks the caret. Returns the text and caret after the line break, or null
// when the textarea should insert a plain newline.
function breakLine(input) {
  const caret = input.indexOf("|");
  const value = input.slice(0, caret) + input.slice(caret + 1);
  const edit = getMarkdownListContinuation(value, caret, caret);
  if (!edit) return null;
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  // The edit spans the renumbered tail, so the caret is the edit's own answer.
  const nextCaret = edit.caret;
  return next.slice(0, nextCaret) + "|" + next.slice(nextCaret);
}

test("continues ordered lists with the next number and the same delimiter", () => {
  assert.equal(breakLine("1. first|"), "1. first\n2. |");
  assert.equal(breakLine("1) first|"), "1) first\n2) |");
  assert.equal(breakLine("9. ninth|"), "9. ninth\n10. |");
  assert.equal(breakLine("09. ninth|"), "09. ninth\n10. |");
  assert.equal(breakLine("1.  wide gap|"), "1.  wide gap\n2.  |");
});

test("continues Chinese enumerations with or without a following space", () => {
  assert.equal(breakLine("1、第一项|"), "1、第一项\n2、|");
  assert.equal(breakLine("1、 第一项|"), "1、 第一项\n2、 |");
  assert.equal(breakLine("2020、2021年都有更新|"), null);
});

test("continues bullet and task lists", () => {
  assert.equal(breakLine("- apple|"), "- apple\n- |");
  assert.equal(breakLine("* apple|"), "* apple\n* |");
  assert.equal(breakLine("+ apple|"), "+ apple\n+ |");
  assert.equal(breakLine("- [x] done|"), "- [x] done\n- [ ] |");
  assert.equal(breakLine("- [ ] todo|"), "- [ ] todo\n- [ ] |");
  assert.equal(breakLine("1. [X] done|"), "1. [X] done\n2. [ ] |");
});

test("keeps nested indentation and only reads the caret's line", () => {
  assert.equal(breakLine("1. parent\n   - child|"), "1. parent\n   - child\n   - |");
  assert.equal(breakLine("- a\n\t2. tabbed|"), "- a\n\t2. tabbed\n\t3. |");
  assert.equal(breakLine("1. one|\n2. two"), "1. one\n2. |\n3. two");
});

test("moves text after the caret into the new item", () => {
  assert.equal(breakLine("1. first|second"), "1. first\n2. |second");
});

test("an empty item ends the list instead of adding another marker", () => {
  assert.equal(breakLine("1. first\n2. |"), "1. first\n|");
  assert.equal(breakLine("- a\n- |"), "- a\n|");
  assert.equal(breakLine("- a\n- [ ] |"), "- a\n|");
  assert.equal(breakLine("- a\n- [ ]|"), "- a\n|");
  assert.equal(breakLine("- a\n  -   |\nnext"), "- a\n|\nnext");
  assert.equal(breakLine("1、第一项\n2、|"), "1、第一项\n|");
});

test("leaves ordinary lines and non-list syntax to the native newline", () => {
  for (const input of [
    "plain text|",
    "-no space|",
    "**bold**|",
    "1.5 meters|",
    "2024.|",
    "---|",
    "* * *|",
    "- - -|",
    "#1. heading|",
    "",
  ]) {
    assert.equal(breakLine(input.includes("|") ? input : "|"), null, input);
  }
});

test("does not continue when the caret is inside the marker or before it", () => {
  assert.equal(breakLine("|1. first"), null);
  assert.equal(breakLine("1.| first"), null);
  assert.equal(breakLine("  |- nested"), null);
});

test("does not continue list-looking lines inside fenced code", () => {
  assert.equal(breakLine("```\n- not a list|"), null);
  assert.equal(breakLine("~~~md\n1. not a list|"), null);
  assert.equal(breakLine("````\n```\n- still code|"), null);
  assert.equal(breakLine("```\ncode\n```\n- list|"), "```\ncode\n```\n- list\n- |");
});

test("leaves selections to the native newline", () => {
  assert.equal(getMarkdownListContinuation("1. first", 3, 8), null);
});

test("a new numbered item moves the numbers below it along", () => {
  assert.equal(breakLine("1. one|\n2. two\n3. three"), "1. one\n2. |\n3. two\n4. three");
  // Text after the caret rides down into the new item, and the list follows it.
  assert.equal(breakLine("1. one| more\n2. two"), "1. one\n2. | more\n3. two");
  // Appending at the end of the list has nothing below to move.
  assert.equal(breakLine("1. one\n2. two|"), "1. one\n2. two\n3. |");
  // A blank line between items is a loose list: the same list, so the same run of numbers.
  assert.equal(breakLine("1. one|\n\n2. two"), "1. one\n2. |\n\n3. two");
});

test("the renumbering continues the list it walks, not the number it likes", () => {
  // A child list keeps its own numbering; the sibling after it continues the parent's.
  assert.equal(
    breakLine("1. one|\n2. two\n   1. child\n3. three"),
    "1. one\n2. |\n3. two\n   1. child\n4. three",
  );
  // Prose at the list's indentation ends it, so the item below starts at 1.
  assert.equal(breakLine("1. one|\n2. two\nprose\n3. three"), "1. one\n2. |\n3. two\nprose\n1. three");
  // The caret's own line is not renumbered by its neighbour below.
  assert.equal(breakLine("1. one\n2. two|\n3. three"), "1. one\n2. two\n3. |\n4. three");
});

test("the renumbering keeps the marker's shape", () => {
  // Zero padding survives, and a marker that grows re-pads the text column.
  assert.equal(breakLine("01. a|\n02. b"), "01. a\n02. |\n03. b");
  assert.equal(breakLine("8. eight|\n9. nine"), "8. eight\n9. |\n10. nine");
  assert.equal(breakLine("9. nine|\n10. ten"), "9. nine\n10. |\n11. ten");
  // The Chinese enumeration keeps its own spacing, without and with a space.
  assert.equal(breakLine("1、一|\n2、二"), "1、一\n2、|\n3、二");
  assert.equal(breakLine("1、 一|\n2、 二"), "1、 一\n2、 |\n3、 二");
  // A bullet list has no numbers, so its lines are left exactly as they are.
  assert.equal(breakLine("- one|\n- two\n- three"), "- one\n- |\n- two\n- three");
});

test("the renumbering stops where the list stops", () => {
  // A fenced block is code: its lines are never renumbered.
  assert.equal(
    breakLine("1. one|\n2. two\n```\n2. code\n```"),
    "1. one\n2. |\n3. two\n```\n2. code\n```",
  );
  // A heading is not a list item: it ends the walk, so the item below restarts at 1.
  assert.equal(breakLine("1. one|\n2. two\n# Heading\n2. after"), "1. one\n2. |\n3. two\n# Heading\n1. after");
  // A bullet at the item's level is a sibling list: it stops the walk, so the
  // ordered item below it starts a new list at 1.
  assert.equal(breakLine("1. one|\n- b\n2. two"), "1. one\n2. |\n- b\n1. two");
  // Enter on an empty item ends the list and renumbers nothing (the editor's rule).
  assert.equal(breakLine("1. one\n2. |\n3. three"), "1. one\n|\n3. three");
});
