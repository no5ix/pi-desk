/**
 * The heading level of each line of a Markdown document.
 *
 * Monaco's Markdown tokenizer spells every `#` heading — level 1 and level 6
 * alike — one `keyword.md`, so the editor's own tokens cannot name a heading's
 * level and the Edit panel painted all six levels in one colour while the
 * outline drew them in six. The level is read here, from the document's own
 * lines, and `components/CodeEditor.tsx` paints it with the outline's ink
 * (`--heading-level-N`).
 *
 * A fenced code block is not a heading: the `#` of a shell comment inside a
 * ``` block is text, and colouring it would put a heading where the document has
 * none. `~~~` fences count too.
 *
 * Setext underlines (`Title` over `=====`) are the other Markdown heading form.
 * `=` is unambiguous and is read; a line of dashes is not — CommonMark calls it a
 * setext level 2 under a paragraph and a thematic break on its own, and telling
 * the two apart is a parser's job, so it is left alone.
 */

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/** An ATX heading: up to three leading spaces, one to six `#`, then a space. */
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
/** A setext level 1 underline, the one form that cannot be read as something else. */
const SETEXT_LEVEL_1 = /^ {0,3}=+[ \t]*$/;
/**
 * A line that is only a rule: three or more of one of `-`, `*`, `_` or `=`, spaces
 * allowed between. It is a heading's underline, a thematic break, or the start of
 * one — and a rule under a rule heads nothing.
 */
function isRuleOnly(line: string): boolean {
  const marks = line.replace(/\s+/g, "");
  return marks.length >= 3 && /^[-=*_]+$/.test(marks) && new Set(marks).size === 1;
}
/** A fence opener or closer: three backticks or three tildes. */
const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * Levels by 1-based line number. A line with no heading has no entry.
 *
 * `lines` is the document's text split on newlines, in the editor's order.
 */
export function markdownHeadingLevels(lines: readonly string[]): Map<number, HeadingLevel> {
  const levels = new Map<number, HeadingLevel>();
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const atx = ATX_HEADING.exec(line);
    if (atx) {
      levels.set(index + 1, atx[1].length as HeadingLevel);
      continue;
    }
    if (SETEXT_LEVEL_1.test(line)) {
      // The heading is the text above the rule. A blank line, a rule, a fence or
      // an ATX heading above is not text, and a heading directly above is that
      // heading's own markup.
      const above = index > 0 ? lines[index - 1] : "";
      const isText = above.trim() !== ""
        && !ATX_HEADING.test(above)
        && !isRuleOnly(above)
        && !FENCE.test(above);
      if (isText) {
        levels.set(index, 1);
        levels.set(index + 1, 1);
      }
    }
  }
  return levels;
}

/** The document's heading levels, in the editor's line order. */
export function markdownHeadingLevelsOfText(text: string): Map<number, HeadingLevel> {
  return markdownHeadingLevels(text.split("\n"));
}
