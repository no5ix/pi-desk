/**
 * The document's headings, and the section numbers the TOC commands write.
 *
 * The normalization pipeline and the ATX/setext rules are the reference's
 * (`src/toc.ts`, `getAllRootHeading`): front matter, leading tabs, HTML comments
 * and fenced code blanked out first, setext underlines turned into ATX headings,
 * trailing whitespace trimmed, then `^ {0,3}#{1,6}` collected with the heading's
 * raw content (a closed `## title ##` loses its trailing hashes).
 *
 * What is not here is the reference's project-level omit list: it reads a VS
 * Code workspace setting that has no equivalent in this app. The `<!-- omit in
 * toc -->` magic comment is honoured.
 */

import { lineText, type CommandResult, type MarkdownDocument, type TextEdit, type TextRange, position, range } from "./document.ts";
import { createSlugUniqueFilter, inlineToPlainText, linkReferenceLabels, type SlugifyMode } from "./slugify.ts";

const ATX = /^ {0,3}(#{1,6})(.*)$/;
const ATX_HEAD = /^ {0,3}#{1,6}(?: |\t|$)/;
/** A fence opener: the run of ticks, and an info string that carries no ticks. */
const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})[^`\r\n]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?: |\t|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/;
const OMIT_COMMENT = /^<!-- omit (in|from) toc -->$/;

export interface Heading {
  /** 1 for `#`, 6 for `######`. */
  level: number;
  /** The heading's inline content, trailing closing hashes removed. */
  rawContent: string;
  /** The heading's line in the document. */
  line: number;
  /** `false` when `<!-- omit in toc -->` keeps it out of the table of contents. */
  canInToc: boolean;
  /** The anchor a reader's viewer generates for it, unique in the document. */
  slug: string;
  /** The text safe to put inside a link's `[…]`. */
  visibleText: string;
}

/**
 * Blank a match out while keeping its line structure, so every heading keeps the
 * line number the editor reports.
 */
function blank(found: string): string {
  return found.replace(/[^\r\n]/g, "");
}

/**
 * The lines the heading scan reads: front matter, HTML comments and fenced code
 * blanked, leading tabs expanded, setext underlines folded into ATX headings,
 * trailing whitespace trimmed.
 */
export function normalizeForHeadings(text: string): string[] {
  const lines = text
    .replace(/^---[\s\S]*?(?:\r?\n)---(?=[ \t]*(?:\r?\n))/, blank)
    .replace(/^\t+/gm, (match) => "    ".repeat(match.length))
    .replace(/^( {0,3})<!--([^]*?)-->.*$/gm, (match, leading: string, content: string) =>
      (leading.length === 0 && /omit (in|from) toc/.test(content) ? match : blank(match)))
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*$\n[\s\S]*?^\1[ \t]*$/gm, blank)
    .split(/\r?\n/g);

  lines.forEach((lineText, i, arr) => {
    const next = arr[i + 1];
    if (
      i < arr.length - 1
      && next !== undefined
      && SETEXT_UNDERLINE.test(next)
      && /^ {0,3}[^ \t\f\v]/.test(lineText)
      && !ATX_HEAD.test(lineText)
      && !LIST_ITEM.test(lineText)
      && !/^ {0,3}>/.test(lineText)
      && !THEMATIC_BREAK.test(lineText)
    ) {
      arr[i] = `${next.includes("=") ? "# " : "## "}${lineText}`;
      arr[i + 1] = "";
    }
    arr[i] = arr[i].replace(/[ \t]+$/, "");
  });
  blankUnclosedFence(lines);
  return lines;
}

/**
 * A fence with no closer runs to the end of the document, so what sits under it
 * is code, not headings. The reference leaves that case alone (its pattern needs
 * a closing fence); following CommonMark here means a stray ``` in a note does
 * not put the rest of the file in the table of contents.
 */
function blankUnclosedFence(lines: string[]): void {
  let open: string | null = null;
  let openerLine = -1;
  lines.forEach((content, i, arr) => {
    if (open === null) {
      const match = FENCE_OPENER.exec(content);
      if (!match) return;
      open = match[1];
      openerLine = i;
      arr[i] = "";
      return;
    }
    const tick = open[0] === "`" ? "`" : "~";
    const closer = new RegExp(`^ {0,3}${tick}{${open.length},}[ \\t]*$`);
    if (closer.test(content)) {
      open = null;
      openerLine = -1;
    }
  });
  if (open !== null) {
    for (let line = openerLine; line < lines.length; line += 1) lines[line] = "";
  }
}

/**
 * Every heading, in document order, with a unique anchor each.
 *
 * `respectOmitComments` is the TOC's view: a heading under
 * `<!-- omit in toc -->` is marked `canInToc: false` (the heading numbering
 * command counts every heading, the TOC counts only those).
 */
export function collectHeadings(text: string, options: { slugifyMode?: SlugifyMode; respectOmitComments?: boolean } = {}): Heading[] {
  const { slugifyMode = "github", respectOmitComments = true } = options;
  const lines = normalizeForHeadings(text);
  // The document's own `[label]: url` definitions: a reference link in a heading
  // resolves to its text only when the label exists, and the anchor follows.
  const references = linkReferenceLabels(text);
  const uniqueSlug = createSlugUniqueFilter(slugifyMode);
  const headings: Heading[] = [];
  for (let line = 0; line < lines.length; line += 1) {
    const content = lines[line];
    if (!ATX_HEAD.test(content)) continue;
    const match = ATX.exec(content)!;
    const rawContent = match[2].replace(/^[ \t]+/, "").replace(/[ \t]+#+[ \t]*$/, "");
    const omitted = respectOmitComments
      && ((line > 0 && OMIT_COMMENT.test(lines[line - 1])) || /<!-- omit (in|from) toc -->$/.test(content));
    headings.push({
      level: match[1].length,
      rawContent,
      line,
      canInToc: !omitted,
      slug: uniqueSlug(rawContent, references),
      visibleText: linkText(rawContent, references),
    });
  }
  return headings;
}

/**
 * The text a TOC link carries: emphasis marks and code spans survive as markup,
 * links, images and inline HTML are dropped, and the characters that would break
 * the surrounding `[…](…)` are escaped. The reference builds this from the
 * Markdown engine's inline tokens; the shape it produces for a heading written in
 * prose is the same, and an emphasis mark here renders literally rather than
 * bold. A code span is kept as written, because its backticks are part of what
 * the reader sees.
 */
export function linkText(raw: string, references?: ReadonlySet<string>): string {
  let out = raw;
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<\/?[A-Za-z][^>]*>/g, "");
  out = out.replace(/!\[[^\]]*\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "");
  out = out.replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()]*\)|\\[^])*\)/g, "$1");
  // A reference link resolves only when the document defines the label; an
  // undefined one stays the text it is written with.
  out = out.replace(/\[([^\]]*)\]\[([^\]]*)\]/g, (all, body, ref) => {
    const key = (ref.trim() === "" ? body : ref).trim().toLowerCase().replace(/\s+/g, " ");
    return references && references.has(key) ? body : all;
  });
  out = out.replace(/<((?:https?|mailto|ftp):[^>\s]*)>/g, "$1");
  // A backslash that stops a closing `###` from closing, or a `*` from emphasising,
  // is punctuation the reader never sees: the engine consumes it, and so does the
  // label. Keeping it would show the escape in the table of contents.
  out = out.replace(/\\([\\`*_{}\[\]()#+\-.!|~])/g, "$1");
  out = out.replace(/\s+/g, " ");
  // Code spans carry their own backticks; escaping them would show the escapes.
  // Only what would break the surrounding `[…](…)` is escaped. The reference
  // escapes the brackets and leaves the emphasis marks alone, so a heading of
  // `**bold**` arrives in the table of contents bold, and a reference link
  // `[text][label]` arrives as the text it is written with, brackets and all:
  // resolving it needs the reference map, and a TOC that resolves what the
  // document does not is worse than one that quotes it.
  return out
    .split(/(`+[^`\n]*`+)/g)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/[[\]\\]/g, "\\$&")))
    .join("");
}

/** The heading's text as a TOC reader sees it, marks stripped. */
export function headingPlainText(heading: Heading): string {
  return inlineToPlainText(heading.rawContent);
}

/** Only the headings inside the TOC's configured level range. */
export function tocHeadings(headings: readonly Heading[], levels: [number, number]): Heading[] {
  const [start, end] = levels;
  return headings.filter((heading) => heading.canInToc && heading.level >= start && heading.level <= end);
}

/** `# 1.2 Title` → the `1.2 ` prefix a repeat of the command must not stack. */
const SECTION_NUMBER = /^(\s{0,3}#+ +)((?:\d{1,9}\.)* )?(.*)/;
const SECTION_NUMBER_BARE = /^(\s{0,3})((?:\d{1,9}\.)* )?(.*)/;

/**
 * Number the headings: `1.`, `1.2.`, `1.2.3.` … from the range's start level,
 * the reference's rule. Running it twice does not stack numbers, because the
 * existing prefix is replaced rather than inserted.
 */
export function addSectionNumbers(doc: MarkdownDocument, levels: [number, number] = [1, 6]): CommandResult {
  // The reference numbers the headings its table of contents would list, so a
  // heading marked `<!-- omit in toc -->` is skipped AND takes no number: the
  // section after it keeps the count it would have had.
  const headings = tocHeadings(collectHeadings(doc.lines.join("\n"), { respectOmitComments: true }), levels);
  if (headings.length === 0) return { edits: [], selections: [] };
  const startDepth = Math.max(levels[0], Math.min(...headings.map((heading) => heading.level)));
  const counters = [0, 0, 0, 0, 0, 0];
  const edits: TextEdit[] = [];
  for (const heading of headings) {
    const level = heading.level;
    counters[level - 1] += 1;
    counters.fill(0, level);
    const number = Array.from({ length: level - startDepth + 1 }, (_, index) => `${counters[index + startDepth - 1]}.`).join("");
    const line = lineText(doc, heading.line);
    const pattern = line.includes("#") ? SECTION_NUMBER : SECTION_NUMBER_BARE;
    const updated = line.replace(pattern, (_all, prefix: string, _old: string, rest: string) => `${prefix}${number} ${rest}`);
    if (updated === line) continue;
    edits.push({ range: lineRange(doc, heading.line), text: updated });
  }
  return { edits, selections: [] };
}

/** Take the section numbers off every heading. */
export function removeSectionNumbers(doc: MarkdownDocument): CommandResult {
  const headings = collectHeadings(doc.lines.join("\n"), { respectOmitComments: false });
  const edits: TextEdit[] = [];
  for (const heading of headings) {
    const line = lineText(doc, heading.line);
    const pattern = line.includes("#") ? SECTION_NUMBER : SECTION_NUMBER_BARE;
    const updated = line.replace(pattern, (_all, prefix: string, _old: string, rest: string) => `${prefix}${rest}`);
    if (updated === line) continue;
    edits.push({ range: lineRange(doc, heading.line), text: updated });
  }
  return { edits, selections: [] };
}

function lineRange(doc: MarkdownDocument, line: number): TextRange {
  return range(position(line, 0), position(line, lineText(doc, line).length));
}
