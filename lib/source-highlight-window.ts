/**
 * How much of a `Source` view Prism colours.
 *
 * The number is a measurement, not a guess. On this app's Prism set, over real
 * files from this repository: tokenizing a file costs about 10 ms at any size,
 * while the React elements `react-syntax-highlighter` builds from those tokens
 * cost 109 ms at 1000 lines, 195 ms at 3000 and 418 ms at 6000 — before the
 * browser has built the DOM, which is the heavier half (a 6000-line file is 3 MB
 * of markup). So a limit has to exist.
 *
 * What must not exist is the cliff. The limit used to be 1000 lines, and past it
 * the pane coloured **nothing**: the same `auto_toc.js` that is bright at 900
 * lines is one flat colour at 1001, and a reader who opens a 5946-line file
 * concludes the app has no highlighting at all. So the window colours the part of
 * the document the reader reaches first, keeps the rest as the plain rows the
 * pane already draws cheaply, and the pane **says where colour stops**.
 */
export const SOURCE_HIGHLIGHT_MAX_LINES = 4_000;

/**
 * The window for a document of `lineCount` lines.
 *
 * `highlightedLines` is what Prism paints, from the top; `capped` is what the
 * pane has to say out loud, because a view that quietly stops colouring is read
 * as a broken highlighter, and the honest sentence costs one row.
 */
export function sourceHighlightWindow(
  lineCount: number,
  maxLines = SOURCE_HIGHLIGHT_MAX_LINES,
): { highlightedLines: number; capped: boolean } {
  const lines = Number.isFinite(lineCount) && lineCount > 0 ? Math.floor(lineCount) : 0;
  return {
    highlightedLines: Math.min(lines, maxLines),
    capped: lines > maxLines,
  };
}
