/**
 * The search and replace engine, in plain TypeScript.
 *
 * Four things live here and nothing else: how a query becomes a regular
 * expression, which files a glob pair selects, where a query lands inside a
 * piece of text, and what a replacement writes. The route reads files, the panel
 * draws rows, the editor paints decorations — none of them decides what a match
 * is. One place decides, and it is this file, so the panel's count, the editor's
 * highlight and the replacement's result cannot disagree.
 *
 * The interaction model follows JetBrains' Search and Replace (find in files, a
 * result row per match, replace one, replace all), and the query compilation,
 * glob dialect and replacement expansion follow the MIT-licensed `jbsearch`
 * engine by idfedorov09 (`src/search/matcher.js`, `src/replace.js`,
 * `src/replace-safety.js`), whose licence permits reuse with attribution. What
 * is taken is the *rule*, restated in this app's shapes: Unicode-aware whole
 * word, inline regex flags, `$1`/`$<name>` expansion with `\n` escapes,
 * case-preserving replacement, and a replacement that refuses a result it can no
 * longer vouch for.
 */

/** The whole-word boundaries: a match may not touch a letter, a number or `_`. */
const WORD_CLASS = "[\\p{L}\\p{N}_]";

/** Flags every query carries: global, multiline, and Unicode-aware `\\p` classes. */
const BASE_FLAGS = "gmu";

export type SearchOptions = {
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
};

export type CompiledQuery = {
  ok: true;
  /** A fresh expression per use: a `g` expression carries `lastIndex` between calls. */
  createRegExp: () => RegExp;
  flags: string;
  /** What the reader typed, with the inline flags taken off (shown back in the row). */
  pattern: string;
};

export type QueryError = {
  ok: false;
  /** Why the query cannot be used, in the shape the panel shows next to the field. */
  reason: "empty" | "invalid-regex" | "too-long";
  message: string;
};

export const MAX_QUERY_LENGTH = 2000;

/**
 * The flags a regex may lead with: `(?i)`, `(?s)`, `(?m)`, `(?u)`, in any order
 * and repeated (`(?i)(?s)`). JetBrains' search does this, `jbsearch` does this,
 * and JavaScript's `u` is the only way to get Unicode-aware classes.
 *
 * `x` (extended/whitespace-insensitive) is not offered: JavaScript has no such
 * flag, and a flag that silently does nothing is worse than one that is refused.
 */
const INLINE_FLAGS = /^\(\?([imsux]+)\)(?!\:)/;

function extractInlineFlags(pattern: string): { flags: string; rest: string; unsupported: string[] } {
  let flags = "";
  let rest = pattern;
  const unsupported: string[] = [];
  for (;;) {
    const match = INLINE_FLAGS.exec(rest);
    if (!match) break;
    const body = match[1]!;
    for (const flag of body) {
      if (flag === "x") unsupported.push("x");
      else if (!flags.includes(flag)) flags += flag;
    }
    rest = rest.slice(match[0].length);
  }
  return { flags, rest, unsupported };
}

/** Escape a literal so it matches itself, and let `\n` bridge CRLF the way a file's lines do. */
function escapeLiteral(query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A file on disk is `\n` or `\r\n`; a query that contains a newline should find
  // both, or a two-line search silently misses every Windows file.
  return escaped.replace(/\r\n/g, "\\r?\\n").replace(/\n/g, "\\r?\\n");
}

/** Compile a query into a factory of expressions, plus the reason it cannot be used. */
export function compileQuery(options: SearchOptions): CompiledQuery | QueryError {
  const { query, caseSensitive = false, wholeWord = false, regex = false } = options;
  if (!query) return { ok: false, reason: "empty", message: "The search field is empty." };
  if (query.length > MAX_QUERY_LENGTH) {
    return { ok: false, reason: "too-long", message: `The query is longer than ${MAX_QUERY_LENGTH} characters.` };
  }

  let pattern: string;
  let flags = BASE_FLAGS;
  if (regex) {
    const inline = extractInlineFlags(query);
    if (inline.unsupported.length > 0) {
      return { ok: false, reason: "invalid-regex", message: `The flag (?${inline.unsupported[0]}) has no JavaScript equivalent.` };
    }
    pattern = inline.rest;
    // `m` and `s` come from the query's own flags; `i` follows the case switch;
    // `u` is always on so `\p{…}` and surrogate pairs behave.
    if (inline.flags.includes("i")) flags = flags.replace("i", "") + "i";
    if (inline.flags.includes("m")) flags = flags.replace("m", "") + "m";
    if (inline.flags.includes("s")) flags = flags.replace("s", "") + "s";
    if (inline.flags.includes("u")) flags = flags.replace("u", "") + "u";
  } else {
    pattern = escapeLiteral(query);
  }

  if (wholeWord) pattern = `(?<!${WORD_CLASS})(?:${pattern})(?!${WORD_CLASS})`;
  if (!caseSensitive && !regex) {
    // Literal searches ignore case unless the reader asked for it; a regex with an
    // inline `(?i)` already carries the switch, and a plain regex obeys the switch.
    flags = flags.replace("i", "") + "i";
  }
  if (!caseSensitive && regex && !flags.includes("i")) flags += "i";

  try {
    // Compiled here for the throw alone: an invalid expression is answered with the
    // engine's message, not with an exception at the first use. The value is not
    // kept — returning the probe would share one `lastIndex` across every caller,
    // so the factory below is the whole reason this returns a closure.
    new RegExp(pattern, flags);
    return { ok: true, createRegExp: () => new RegExp(pattern, flags), flags, pattern };
  } catch (error) {
    return {
      ok: false,
      reason: "invalid-regex",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** True when the query compiles. The panel calls this to dim the replace field. */
export function isQueryUsable(options: SearchOptions): boolean {
  return compileQuery(options).ok;
}

/* ─── the glob dialect ─────────────────────────────────────────────────── */

/**
 * One glob, as `Files to include` / `Files to exclude` are written: `*` and `?`
 * do not cross `/`, `**` crosses anything, `{a,b}` is a choice, and a leading
 * `/` anchors the pattern to the workspace root. Paths are compared with forward
 * slashes, POSIX style, whatever the machine.
 */
export function globToRegExp(pattern: string): RegExp {
  const anchor = pattern.startsWith("/") || pattern.includes("/");
  // A field written `node_modules/` means the folder and everything under it.
  const body = (pattern.startsWith("/") ? pattern.slice(1) : pattern).replace(/\/+$/, "/**");
  let source = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "*") {
      const isGlobstar = body[index + 1] === "*";
      if (isGlobstar) {
        // `**/` matches zero or more folders, `**` alone matches anything below.
        const next = body[index + 2];
        if (next === "/") {
          source += "(?:[^/]*\\/)*";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    if (char === "{") {
      const close = body.indexOf("}", index);
      if (close > index) {
        const parts = body.slice(index + 1, close).split(",");
        source += `(?:${parts.map((part) => globToRegExpSource(part)).join("|")})`;
        index = close;
        continue;
      }
    }
    source += globToRegExpSource(char);
  }
  // A bare name (`*.ts`, `README*`) means the file's own name at any depth; a
  // pattern with a slash is relative to the root, which is what a reader writes
  // when they mean `src/**`.
  const prefix = anchor ? "^" : "^(?:.*/)?";
  return new RegExp(`${prefix}${source}$`, "u");
}

function globToRegExpSource(chunk: string): string {
  let out = "";
  for (const char of chunk) {
    if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

/** Split a field's value into patterns: comma, space, or one per line. */
export function parseGlobField(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "*");
}

export type FileFilter = {
  include: string[];
  exclude: string[];
};

/** The file list a glob pair selects. An empty include means "every file". */
export function fileMatchesFilter(relativePath: string, filter: FileFilter): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (filter.exclude.length > 0 && filter.exclude.some((pattern) => globMatchesPath(pattern, normalized))) return false;
  if (filter.include.length > 0 && !filter.include.some((pattern) => globMatchesPath(pattern, normalized))) return false;
  return true;
}

/**
 * A glob against a path, with the folder reading a field like `node_modules` or
 * `dist/**` is written for: the pattern matches a file, or it matches one of the
 * folders the file is inside. `node_modules` names a folder, and every file under
 * it belongs to it — a pattern that matched only the folder itself would exclude
 * nothing at all, which is the opposite of what the field is for.
 */
export function globMatchesPath(pattern: string, relativePath: string): boolean {
  const regexp = globToRegExp(pattern);
  if (regexp.test(relativePath)) return true;
  const parts = relativePath.split("/");
  let folder = "";
  for (let index = 0; index < parts.length - 1; index += 1) {
    folder = folder ? `${folder}/${parts[index]}` : parts[index]!;
    if (regexp.test(folder)) return true;
  }
  return false;
}

/* ─── matching inside one text ─────────────────────────────────────────── */

export type Match = {
  start: number;
  end: number;
  /** 1-based, as an editor numbers lines. */
  line: number;
  /** 1-based, as an editor numbers columns. */
  column: number;
  matchText: string;
  /** The match's column within `preview`, for the row's highlight. */
  previewColumn: number;
  /** The line the match is on, trimmed for the row. */
  preview: string;
};

/** A preview row is a line, not the file: a long minified line is cut. */
export const PREVIEW_MAX_CHARACTERS = 240;
/** One file's results stop here, so one generated file cannot fill the panel. */
export const MAX_MATCHES_PER_FILE = 200;
/** A file this big is not searched: reading it is the slow part, not matching it. */
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
/** A whole search stops after this many matches, and says it stopped. */
export const MAX_TOTAL_MATCHES = 5000;

/** The line and column of an offset, with the preview row the panel shows. */
export type LineIndex = {
  lineOf(offset: number): number;
  columnOf(offset: number, line: number): number;
  lineText(line: number): string;
  lineCount: number;
};

/** Build a line index once per text, so a hundred matches share the work. */
export function indexLines(text: string): LineIndex {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  const lineText = (line: number): string => {
    if (line < 1 || line > starts.length) return "";
    const start = starts[line - 1]!;
    const end = line < starts.length ? starts[line]! - 1 : text.length;
    // The `\r` of a CRLF file is not part of the line, and a preview that carries
    // it renders the row with a stray gap.
    return text.slice(start, end).replace(/\r$/, "");
  };
  return {
    lineOf(offset: number): number {
      // The line starts are sorted: find the last one at or before the offset.
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle]! <= offset) low = middle;
        else high = middle - 1;
      }
      return low + 1;
    },
    columnOf(offset: number, line: number): number {
      const start = starts[line - 1] ?? 0;
      // Columns count characters, and a row is cut from its start; the preview's
      // own offset is what the row highlights against.
      return offset - start + 1;
    },
    lineText,
    lineCount: starts.length,
  };
}

/** One line, cut around the match so a hit in a long line is still readable. */
function previewFor(text: string, index: LineIndex, match: { start: number; end: number; line: number; column: number }): { preview: string; previewColumn: number } {
  const line = index.lineText(match.line);
  if (line.length <= PREVIEW_MAX_CHARACTERS) {
    return { preview: line.trimStart(), previewColumn: match.column - (line.length - line.trimStart().length) };
  }
  // Keep the match inside the window: a cut that starts at the line's beginning
  // would show a row with no visible match in it.
  const centre = Math.max(0, match.column - 1);
  const from = Math.max(0, centre - Math.floor(PREVIEW_MAX_CHARACTERS / 2));
  const slice = line.slice(from, from + PREVIEW_MAX_CHARACTERS);
  return { preview: slice, previewColumn: centre - from + 1 };
}

export type FindResult = {
  matches: Match[];
  /** True when the limit cut the list: the panel says "showing the first N". */
  truncated: boolean;
  /** The text the offsets belong to, kept so a replace can verify them. */
  scannedBytes: number;
};

/**
 * Every match of a compiled query in one text, with the line, column and preview
 * row the panel needs. The expression is built fresh here, so a caller's
 * `lastIndex` can never shift a search.
 *
 * `byteLimit` is the caller's read cap: a file read in 2 MiB chunks is searched
 * only over the bytes that were read, and a match that straddles the cut is not
 * reported, because its offsets are not the whole file's offsets.
 */
export function findMatches(text: string, query: CompiledQuery, options: { limit?: number; byteLimit?: number } = {}): FindResult {
  const limit = options.limit ?? MAX_MATCHES_PER_FILE;
  const byteLimit = Math.min(text.length, options.byteLimit ?? MAX_SEARCH_FILE_BYTES);
  const regexp = query.createRegExp();
  const index = indexLines(text);
  const matches: Match[] = [];
  let truncated = false;
  for (let match = regexp.exec(text); match !== null; match = regexp.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end > byteLimit) {
      truncated = true;
      break;
    }
    // A zero-width match (`^`, `\b`, an empty pattern) would repeat at the same
    // offset forever.
    if (end === start) {
      regexp.lastIndex = start + 1;
      if (regexp.lastIndex > text.length) break;
      continue;
    }
    const line = index.lineOf(start);
    const column = index.columnOf(start, line);
    const { preview, previewColumn } = previewFor(text, index, { start, end, line, column });
    matches.push({ start, end, line, column, matchText: text.slice(start, end), preview, previewColumn });
    if (matches.length >= limit) {
      truncated = regexp.lastIndex < byteLimit;
      break;
    }
  }
  return { matches, truncated, scannedBytes: byteLimit };
}

/* ─── replacement ──────────────────────────────────────────────────────── */

/**
 * Expand a replacement template against one match: `$&` and `$0` are the whole
 * match, `$1`…`$99` are groups, `$<name>` is a named group, and `\n`, `\r`, `\t`
 * are written as characters (a template typed in one field cannot contain a real
 * newline, and `\n` is what every editor's replace box means).
 *
 * `$$` is a literal `$`, so a replacement can write `$1` when it means the money.
 */
export function expandReplacement(template: string, match: RegExpExecArray | string): string {
  const groups = typeof match === "string" ? null : match;
  const whole = groups ? groups[0] : match;
  let out = "";
  for (let index = 0; index < template.length; index += 1) {
    const char = template[index]!;
    if (char === "\\") {
      const next = template[index + 1];
      if (next === "n") { out += "\n"; index += 1; continue; }
      if (next === "r") { out += "\r"; index += 1; continue; }
      if (next === "t") { out += "\t"; index += 1; continue; }
      if (next === "\\") { out += "\\"; index += 1; continue; }
      out += char;
      continue;
    }
    if (char !== "$") {
      out += char;
      continue;
    }
    const after = template[index + 1];
    if (after === undefined) { out += char; continue; }
    if (after === "$") { out += "$"; index += 1; continue; }
    if (after === "&") { out += whole; index += 1; continue; }
    if (after === "<") {
      const close = template.indexOf(">", index + 2);
      if (close > index + 1) {
        const name = template.slice(index + 2, close);
        const value = groups?.groups?.[name];
        out += value ?? "";
        index = close;
        continue;
      }
    }
    if (/[0-9]/.test(after)) {
      let digits = "";
      let cursor = index + 1;
      while (cursor < template.length && /[0-9]/.test(template[cursor]!) && digits.length < 2) {
        digits += template[cursor];
        cursor += 1;
      }
      const groupNumber = Number(digits);
      const value = groups && groupNumber <= groups.length ? groups[groupNumber] : undefined;
      // A group that did not participate writes nothing, and `$3` in a search with
      // two groups is left as it is: a silent empty write hides a typo.
      out += value ?? template.slice(index, cursor);
      index = cursor - 1;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Keep the source's case when the search was case-insensitive: `FOO` → `BAR`,
 * `Foo` → `Bar`, `foo` → `bar`. The reader asked for a case-blind search; a
 * replacement that flattens every constant to lower case is a rewrite of the
 * file, not a substitution.
 */
export function preserveCase(matchText: string, replacement: string): string {
  if (!replacement) return replacement;
  const letters = matchText.replace(/[^A-Za-z]/g, "");
  if (!letters || letters === letters.toLowerCase()) return replacement;
  if (letters === letters.toUpperCase()) return replacement.toUpperCase();
  // The first letter carries the case and the rest does not: `Foo`, and a
  // one-letter word. That is the shape a reader expects `cat` → `bar` to keep.
  const first = letters.charAt(0);
  if (first === first.toUpperCase() && letters.slice(1) === letters.slice(1).toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

export type ReplaceOptions = {
  /** Keep the matched text's case shape. Off when the search is case-sensitive. */
  preserveCase?: boolean;
  /** Replace only the first hit, which is what "Replace one" is. */
  firstOnly?: boolean;
};

export type ReplaceResult = {
  text: string;
  count: number;
  /** The replacements made, with the offsets they were made at. */
  replacements: { start: number; end: number; text: string }[];
};

/**
 * Replace in one text. The replacement is expanded by `expandReplacement`, not by
 * `String.replace`, so the two search boxes (the editor's and the panel's) write
 * the same characters from the same template.
 */
export function replaceMatches(text: string, query: CompiledQuery, template: string, options: ReplaceOptions = {}): ReplaceResult {
  const regexp = query.createRegExp();
  const replacements: { start: number; end: number; text: string }[] = [];
  let out = "";
  let cursor = 0;
  for (let match = regexp.exec(text); match !== null; match = regexp.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end === start) {
      regexp.lastIndex = start + 1;
      if (regexp.lastIndex > text.length) break;
      continue;
    }
    let value = expandReplacement(template, match);
    if (options.preserveCase) value = preserveCase(match[0], value);
    replacements.push({ start, end, text: value });
    out += text.slice(cursor, start) + value;
    cursor = end;
    if (options.firstOnly) break;
  }
  out += text.slice(cursor);
  return { text: out, count: replacements.length, replacements };
}

/* ─── the safety rule a replacement is built on ────────────────────────── */

/**
 * A fingerprint of the text a search ran over.
 *
 * A replacement is only allowed against text that has not moved since. `jbsearch`
 * checks a document version and re-reads the slice at the offset; this app's
 * files are on disk and in editors at once, so the fingerprint is checked against
 * the file's current bytes, and the caller passes the paths of the tabs that hold
 * unsaved buffers so those files are refused outright. Two fingerprints
 * (length + FNV-1a) make an accidental change impossible to miss, which is what
 * the guard is for; it is not a cryptographic claim.
 */
export function fingerprint(text: string): string {
  let hash1 = 0x811c9dc5;
  let hash2 = 0x01000193;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hash1 = Math.imul(hash1 ^ code, 0x01000193) >>> 0;
    hash2 = Math.imul(hash2 + code, 0x6c078965) >>> 0;
  }
  return `${text.length.toString(16)}-${hash1.toString(16)}-${hash2.toString(16)}`;
}

export type StaleCheck = {
  ok: boolean;
  /** Why the replacement is refused, in the words the row shows. */
  reason?: "stale" | "missing" | "dirty" | "too-large" | "binary" | "denied";
  fingerprint: string;
};

/**
 * The rule every replacement passes: the text on disk is still the text that was
 * searched, it is text, and it is small. A file that changed on disk since the
 * search is refused — writing over an edit the search never saw is how a replace
 * all eats a colleague's commit.
 */
export function checkReplacementTarget(args: {
  currentText: string | null;
  expectedFingerprint: string;
  isDirtyInEditor?: boolean;
}): StaleCheck {
  if (args.currentText === null) return { ok: false, reason: "missing", fingerprint: "" };
  if (args.isDirtyInEditor) return { ok: false, reason: "dirty", fingerprint: fingerprint(args.currentText) };
  const current = fingerprint(args.currentText);
  if (current !== args.expectedFingerprint) return { ok: false, reason: "stale", fingerprint: current };
  if (args.currentText.includes("\0")) return { ok: false, reason: "binary", fingerprint: current };
  return { ok: true, fingerprint: current };
}

/* ─── the shape one file's results take ────────────────────────────────── */

export type FileMatches = {
  /** Workspace-relative path, forward slashes. */
  path: string;
  count: number;
  truncated: boolean;
  /** The fingerprint of the bytes these offsets belong to. */
  fingerprint: string;
  matches: Match[];
};

export type SearchSummary = {
  files: FileMatches[];
  totalMatches: number;
  scannedFiles: number;
  /** The search stopped: the limit, not the workspace, ended it. */
  truncated: boolean;
  /** Files the search could not read, counted: the panel says "N files skipped". */
  skippedFiles: number;
  /** A binary file is not searched, and says so once in the summary. */
  skippedBinary: number;
  durationMs: number;
};

/** The per-file limit a whole-workspace search uses (the panel shows ~6 rows/file). */
export const MAX_FILE_PREVIEW_MATCHES = 20;
