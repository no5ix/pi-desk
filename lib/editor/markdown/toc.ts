/**
 * The table of contents: build it, insert it, and update the one that is there.
 *
 * The text is the reference's (`src/toc.ts`, `generateTocText`): two spaces of
 * indentation per level below the document's first heading level, the configured
 * marker, and `[heading](#anchor)` rows (plain text on request).
 *
 * The reference finds the TOC to replace through markdown-it's token stream. This
 * app has no Markdown engine in the editor, so it matches the TOC's *shape*: a
 * run of list items whose rows are all links to in-document anchors (plain text
 * in the plaintext mode), preceded by no `<!-- no toc -->`, and close enough to
 * the generated text that a hand-written bullet list of prose is not
 * overwritten. The similarity test — common-prefix ratio plus the bigram
 * coefficient — is the reference's, with the same `> 0.5` bar.
 */

import { lineText, position, range, type CommandResult, type MarkdownDocument, type TextEdit, type TextRange } from "./document.ts";
import { collectHeadings, tocHeadings, type Heading } from "./headings.ts";
import { fencedLineFlags } from "./lists.ts";
import type { SlugifyMode } from "./slugify.ts";

const LIST_ITEM = /^[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const TOC_MARKER = /^[ \t]{0,3}<!--\s*(?:toc|TOC)\s*-->[ \t]*$/i;
const NO_TOC = /^[ \t]{0,3}<!--\s*no toc\s*-->[ \t]*$/i;
/** A TOC row: a link to an anchor in the same document. */
const ANCHOR_ROW = /^\[[^\]]*\]\(#\S*\)[ \t]*$/;

export interface TocSettings {
  levels: [number, number];
  marker: string;
  orderedList: boolean;
  plaintext: boolean;
  slugifyMode: SlugifyMode;
}

/**
 * The TOC's lines, from the document's headings.
 *
 * The indentation counts levels below the document's own first heading level, so
 * a document that starts at `##` gets a flat list, not one that starts indented.
 * A nested level lines up under the text of the item above it — the marker plus
 * one space — which is the reference's adaptive list indentation, and the reason
 * a tenth item, whose `10.` is a character wider, moves its children with it.
 */
export function generateTocText(text: string, settings: TocSettings): string {
  const headings = tocHeadings(collectHeadings(text, { slugifyMode: settings.slugifyMode }), settings.levels);
  if (headings.length === 0) return "";
  const [startLevel, endLevel] = settings.levels;
  const startDepth = Math.max(startLevel, Math.min(...headings.map((heading) => heading.level)));
  const counters: number[] = new Array(endLevel - startDepth + 1).fill(0);
  // Where each relative level starts: the row above, plus that row's marker and
  // the one space after it.
  const indents: number[] = [0];
  // A level whose parent row never appeared (a document whose first heading is
  // `##`, with nothing above it) still has to sit at its level's column, so the
  // step falls back to the width a marker of this list has.
  const step = (settings.orderedList ? "1." : settings.marker).length + 1;
  const indentOf = (level: number): number => indents[level] ?? level * step;
  const rows: string[] = [];
  for (const heading of headings) {
    const relative = heading.level - startDepth;
    const order = (counters[relative] += 1);
    const marker = settings.orderedList ? `${order}.` : settings.marker;
    const indent = " ".repeat(indentOf(relative));
    const label = settings.plaintext ? heading.visibleText : `[${heading.visibleText}](#${heading.slug})`;
    rows.push(`${indent}${marker} ${label}`);
    indents[relative + 1] = indentOf(relative) + marker.length + 1;
    if (settings.orderedList) counters.fill(0, relative + 1);
  }
  // A TOC cannot start indented: the first list has to be at the left margin.
  while (rows.length > 0 && /^[ \t]/.test(rows[0])) rows.shift();
  return `${rows.join("\n")}\n`;
}

/** Insert the TOC: after a `<!-- TOC -->` marker, else at the caret's line. */
export function createToc(doc: MarkdownDocument, settings: TocSettings, selection: TextRange): CommandResult | null {
  const text = doc.lines.join("\n");
  const toc = generateTocText(text, settings);
  if (toc === "") return { edits: [], selections: [], notice: "markdown.notice.noHeadings" };
  const markerLine = doc.lines.findIndex((line) => TOC_MARKER.test(line));
  const line = markerLine >= 0 ? markerLine + 1 : selection.start.line;
  const edits: TextEdit[] = [{ range: range(position(line, 0), position(line, 0)), text: toc }];
  const endLine = line + toc.split("\n").length - 1;
  return { edits, selections: [{ selection: range(position(endLine, 0), position(endLine, 0)), active: position(endLine, 0) }] };
}

/** Replace every TOC in the document with a fresh one. */
export function updateToc(doc: MarkdownDocument, settings: TocSettings): CommandResult | null {
  const text = doc.lines.join("\n");
  const toc = generateTocText(text, settings);
  if (toc === "") return { edits: [], selections: [], notice: "markdown.notice.noHeadings" };
  const ranges = detectTocRanges(doc, toc, settings.plaintext);
  if (ranges.length === 0) return { edits: [], selections: [], notice: "markdown.notice.noTocFound" };
  const edits: TextEdit[] = ranges.map((target) => ({ range: target, text: toc }));
  return { edits, selections: [] };
}

/**
 * The TOC ranges: every run of list items that reads as a table of contents and
 * resembles the generated text.
 */
export function detectTocRanges(doc: MarkdownDocument, newText: string, plaintext: boolean): TextRange[] {
  const ranges: TextRange[] = [];
  for (const run of listRuns(doc)) {
    if (run.start > 0 && NO_TOC.test(lineText(doc, run.start - 1))) continue;
    const items = run.items.map((line) => itemBody(doc, line));
    const readsAsToc = plaintext
      ? items.every((body) => !body.includes("](#") && !body.includes("]("))
      : items.every((body) => ANCHOR_ROW.test(body.trim()));
    if (!readsAsToc) continue;
    const end = trimTrailingBlank(doc, run.end);
    const listText = doc.lines.slice(run.start, end).join("\n");
    if (commonPrefixRatio(newText, listText) + bigramSimilarity(newText, listText) > 0.5) {
      // The range runs to the start of the line after the list, so the list's own
      // newline is replaced with the new text's. At the document's end there is
      // no next line to reach for.
      const lastLine = doc.lines.length - 1;
      const stop = end > lastLine ? position(lastLine, lineText(doc, lastLine).length) : position(end, 0);
      ranges.push(range(position(run.start, 0), stop));
    }
  }
  return ranges;
}

/**
 * Runs of list items: a marker line, plus the lines that belong to its items
 * (indented continuation lines and nested markers), stopping at a blank line that
 * is followed by a non-indented line.
 */
function listRuns(doc: MarkdownDocument): { start: number; end: number; items: number[] }[] {
  const runs: { start: number; end: number; items: number[] }[] = [];
  let current: { start: number; end: number; items: number[] } | null = null;
  const indentOf = (line: string) => (/^[ \t]*/.exec(line)?.[0] ?? "").length;
  // A list inside a fenced block is code, not a table of contents: the reference
  // reads the document through its Markdown engine, and a fence is a block that
  // holds no list. Treating it as one edits a code sample the reader wrote.
  const insideFence = fencedLineFlags(doc);
  for (let line = 0; line < doc.lines.length; line += 1) {
    const content = doc.lines[line];
    if (insideFence[line]) {
      if (current) {
        runs.push(current);
        current = null;
      }
      continue;
    }
    if (LIST_ITEM.test(content)) {
      if (!current) current = { start: line, end: line + 1, items: [] };
      current.items.push(line);
      current.end = line + 1;
      continue;
    }
    if (current && content.trim() !== "" && indentOf(content) >= 2) {
      current.end = line + 1;
      continue;
    }
    if (current && content.trim() === "") {
      // A blank line only keeps the run alive while the next line continues it.
      const next = doc.lines[line + 1];
      if (next !== undefined && (LIST_ITEM.test(next) || (next.trim() !== "" && indentOf(next) >= 2))) continue;
    }
    if (current) {
      runs.push(current);
      current = null;
    }
  }
  if (current) runs.push(current);
  return runs;
}

/** An item's text, its marker removed. */
function itemBody(doc: MarkdownDocument, line: number): string {
  const content = lineText(doc, line);
  const match = /^([ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/.exec(content);
  return match ? content.slice(match[0].length) : content;
}

/** The end of a run, with trailing blank lines cut off. */
function trimTrailingBlank(doc: MarkdownDocument, end: number): number {
  let last = end;
  while (last > 0 && lineText(doc, last - 1).trim() === "") last -= 1;
  return Math.max(last, end);
}

/** The reference's `commonPrefixLength` over the shorter string's length. */
export function commonPrefixRatio(first: string, second: string): number {
  const length = Math.min(first.length, second.length);
  if (length === 0) return 0;
  let shared = 0;
  while (shared < length && first[shared] === second[shared]) shared += 1;
  return shared / length;
}

/**
 * The bigram (Dice) coefficient `string-similarity`'s `compareTwoStrings`, which
 * the reference compares against: shared bigrams over the combined length.
 */
export function bigramSimilarity(first: string, second: string): number {
  const a = first.replace(/\s+/g, " ");
  const b = second.replace(/\s+/g, " ");
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bigram = a.slice(i, i + 2);
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bigram = b.slice(i, i + 2);
    const count = counts.get(bigram) ?? 0;
    if (count > 0) {
      counts.set(bigram, count - 1);
      shared += 1;
    }
  }
  return (2 * shared) / (a.length + b.length);
}

/** Headings that would appear in the TOC, for the panel's preview. */
export function previewHeadings(text: string, settings: TocSettings): Heading[] {
  return tocHeadings(collectHeadings(text, { slugifyMode: settings.slugifyMode }), settings.levels);
}
