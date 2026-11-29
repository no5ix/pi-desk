/**
 * Per-document editor settings: the syntax language and the indentation.
 *
 * Both belong to a **document**, not to the panel. One file is TypeScript and another
 * is Markdown, and the panel shows one at a time; a setting kept on the editor would
 * be one setting for the whole panel, and a tab switch would carry the last file's
 * language onto the next. So the record lives on the tab, and the editor is told what
 * this document's setting is every time it shows one.
 *
 * The language ids are Monaco's own (`monaco.languages.getLanguages()`), and the
 * default for a file is derived from its path by `lib/editor/language.ts`. The
 * indentation is expressed in the two things a document actually has — a tab stop and
 * whether the Tab key inserts spaces — and never rewritten into the text: changing the
 * setting moves the caret and the indent guides, it does not touch a single byte. Only
 * the explicit "Convert" actions edit the file, and they say so.
 */

/** The two ways a document indents. */
export type IndentKind = "spaces" | "tabs";

export interface IndentSetting {
  kind: IndentKind;
  /** The tab stop in columns; for spaces, how many of them one indent is. */
  size: number;
}

/** The editor's default, and the shape of a document the app has not measured. */
export const DEFAULT_INDENT: IndentSetting = { kind: "spaces", size: 4 };

/** The widths the indentation menu offers: the list a reader can scan in one glance. */
export const INDENT_SIZES = [1, 2, 3, 4, 5, 6, 7, 8];

/** The setting, in the words a menu row and a tooltip use. */
export function indentLabel(setting: IndentSetting): string {
  return setting.kind === "tabs" ? `Tab: ${setting.size}` : `Spaces: ${setting.size}`;
}

/**
 * The setting as the unit it puts in the document: what "Indent Using Spaces" and
 * "Change Tab Display Size" together promise, in characters.
 */
export function indentUnit(setting: IndentSetting): string {
  return setting.kind === "tabs" ? "\t".repeat(1) : " ".repeat(setting.size);
}

/** The options a Monaco model takes for a setting (the model owns its own indentation). */
export function indentModelOptions(setting: IndentSetting): { tabSize: number; insertSpaces: boolean } {
  return {
    tabSize: Math.max(1, Math.min(32, Math.trunc(setting.size) || 1)),
    insertSpaces: setting.kind === "spaces",
  };
}

/** A model's options, back into the setting the menu shows. */
export function indentFromModelOptions(options: { tabSize: number; insertSpaces: boolean }): IndentSetting {
  return { kind: options.insertSpaces ? "spaces" : "tabs", size: Math.max(1, Math.trunc(options.tabSize) || 1) };
}

/** Whether two settings are the same setting (a menu row's check mark). */
export function sameIndent(a: IndentSetting | null | undefined, b: IndentSetting | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.size === b.size;
}

/**
 * The document's own indentation, from the first indented lines.
 *
 * The rule is the editor's own "Detect Indentation from Content": look at the leading
 * whitespace of the lines that have any, and the shape that appears is the document's.
 * Tabs win when a line opens with one, because a tab in the leading column of a source
 * file is a convention, not an accident. A file with no leading whitespace at all has
 * no answer, and the caller keeps the default.
 */
export function detectIndentSetting(text: string, defaultSize = DEFAULT_INDENT.size): IndentSetting {
  const lines = text.split("\n", 200);
  for (const line of lines) {
    const leading = /^[ \t]+/.exec(line);
    if (!leading) continue;
    const run = leading[0];
    if (run.includes("\t")) return { kind: "tabs", size: defaultSize };
    // The first run of spaces is the smallest unit the file uses.
    const size = Math.min(INDENT_SIZES[INDENT_SIZES.length - 1], run.length);
    return { kind: "spaces", size };
  }
  return DEFAULT_INDENT;
}

/**
 * A document's indentation measured the way a reader would: the smallest step the
 * lines open by. `detectIndentSetting` answers with the first line's shape, which is
 * what "Detect Indentation from Content" means; this is the helper a caller uses when
 * it wants the file's step rather than its first line.
 */
export function dominantIndentSetting(text: string, fallback: IndentSetting = DEFAULT_INDENT): IndentSetting {
  const lines = text.split("\n", 2000);
  let spaces: number | null = null;
  for (const line of lines) {
    const leading = /^[ \t]+/.exec(line);
    if (!leading) continue;
    if (leading[0].includes("\t")) return { kind: "tabs", size: fallback.size };
    if (spaces === null || leading[0].length < spaces) spaces = leading[0].length;
  }
  return spaces === null ? fallback : { kind: "spaces", size: spaces };
}

/** One line's leading whitespace, converted. A blank line keeps nothing. */
function convertLine(line: string, from: IndentSetting, to: IndentSetting): string {
  const leading = /^[ \t]+/.exec(line);
  if (!leading) return line;
  const run = leading[0];
  const columns = indentColumns(run, from);
  return `${buildIndent(columns, to)}${line.slice(run.length)}`;
}

/** How many columns a run of leading whitespace occupies under a setting. */
export function indentColumns(run: string, setting: IndentSetting): number {
  let columns = 0;
  for (const char of run) {
    if (char === "\t") columns += setting.size;
    else columns += 1;
  }
  return columns;
}

/** The whitespace for a column count, in the target's shape. */
export function buildIndent(columns: number, setting: IndentSetting): string {
  if (columns <= 0) return "";
  if (setting.kind === "tabs") return "\t".repeat(Math.round(columns / setting.size));
  return " ".repeat(columns);
}

/**
 * The document's indentation rewritten: the explicit "Convert Indentation to Spaces /
 * Tabs" action. This is the one place a setting change touches the text, and the menu
 * asks for it by name — the reader chose to re-indent the file, not to look at it
 * under another tab stop.
 */
export function convertIndentation(text: string, from: IndentSetting, to: IndentSetting): string {
  if (from.kind === to.kind && from.size === to.size) return text;
  return text.split("\n").map((line) => convertLine(line, from, to)).join("\n");
}

/**
 * Every line's trailing whitespace, taken out.
 *
 * The rule is the editor's own "Trim Trailing Whitespace": the spaces and tabs at the
 * end of a line, and nothing else. A CRLF file's carriage return is the line ending,
 * not trailing space, so the run trimmed is the one before it — a trim that turned a
 * CRLF file into an LF file would be a whole-file diff in the middle of a tidy-up.
 */
export function trimTrailingWhitespace(text: string): string {
  return text.split("\n").map((line) => line.replace(/[ \t]+(?=\r?$)/, "")).join("\n");
}

/** The extension a language id implies, for "Save As" of a temp file. Null when the id implies none. */
export function extensionForLanguage(language: string): string | null {
  switch (language) {
    case "typescript": return "ts";
    case "javascript": return "js";
    case "json": return "json";
    case "markdown": return "md";
    case "css": return "css";
    case "html": return "html";
    case "yaml": return "yaml";
    case "xml": return "xml";
    case "python": return "py";
    case "shell": return "sh";
    case "sql": return "sql";
    case "rust": return "rs";
    case "go": return "go";
    case "plaintext": return "txt";
    default: return null;
  }
}
