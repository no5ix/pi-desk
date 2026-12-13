import type { AssistantContentBlock, ToolResultMessage } from "./types";
import { fillContentGaps } from "./assistant-content";
import { resolveLocalFilePath } from "./file-links";
import { isApplyPatchToolName, isEditToolName, isWriteToolName } from "./tool-names";
import {
  applyPatchPreviewToFiles,
  applyPatchResultHasFailures,
  getApplyPatchAppliedFiles,
  getApplyPatchInputText,
  parseApplyPatchInput,
} from "./apply-patch";
import { parseUnifiedPatch, type SplitDiffFile } from "./patch";

/** The session page's "Edited files" cards — the finished turn's card in MessageView and the
 *  live band above the composer in ChatWindow — are hidden by request. The code stays; flipping
 *  this back to true restores both displays. */
export const SESSION_WRITTEN_FILES_PANEL_ENABLED = false;

export interface WrittenFile {
  /** Resolved absolute path of a file this turn wrote. */
  filePath: string;
  /** Lines added across the turn's calls on this file, when any call reported them. */
  added?: number;
  /** Lines removed across the turn's calls on this file, when any call reported them. */
  removed?: number;
  /** The write was not a write/edit/apply_patch tool call: a script the turn ran
   *  (codemode, bash, …) named this file at a resolvable literal path. The card
   *  labels such rows so it never claims a tool call it did not see. */
  scripted?: boolean;
}

interface LineStats {
  added: number;
  removed: number;
}

function countTextLines(text: string): number {
  return splitLines(text).length;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Lines one replacement changed. Models quote surrounding context in oldText
 * and newText, so counting both whole would report a one-line fix as +10 −10;
 * lines the two share at the start and end are not changes.
 */
export function changedLineCounts(before: string, after: string): LineStats {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { removed: a.length - start - end, added: b.length - start - end };
}

function statsFromRows(file: SplitDiffFile): LineStats {
  const stats = { added: 0, removed: 0 };
  for (const row of file.rows) {
    if (row.type !== "line") continue;
    if (row.left.type === "removed") stats.removed++;
    if (row.right.type === "added") stats.added++;
  }
  return stats;
}

/**
 * Line counts for one write/edit call. `write` reports its whole content as
 * added — the tool does not say what it replaced. `edit` reads pi's numbered
 * diff (`+12 text` / `-12 text`) or a unified patch from `details`, and falls
 * back to the old/new text in its input.
 */
function readWriteEditStats(toolName: string, input: Record<string, unknown> | undefined, result: ToolResultMessage): LineStats | null {
  if (isWriteToolName(toolName)) {
    const content = input?.content;
    return typeof content === "string" ? { added: countTextLines(content), removed: 0 } : null;
  }

  const details = result.details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const record = details as Record<string, unknown>;
    if (typeof record.diff === "string" && record.diff.length > 0) {
      const stats = { added: 0, removed: 0 };
      for (const line of record.diff.split(/\r?\n/)) {
        if (/^\+\s*\d+ /.test(line)) stats.added++;
        else if (/^-\s*\d+ /.test(line)) stats.removed++;
      }
      if (stats.added > 0 || stats.removed > 0) return stats;
    }
    if (typeof record.patch === "string") {
      const files = parseUnifiedPatch(record.patch);
      if (files) {
        return files.map(statsFromRows).reduce((sum, s) => ({ added: sum.added + s.added, removed: sum.removed + s.removed }), { added: 0, removed: 0 });
      }
    }
  }

  const edits = Array.isArray(input?.edits) ? input.edits : input ? [input] : [];
  let found = false;
  const stats = { added: 0, removed: 0 };
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const { oldText, newText, old_string, new_string } = edit as Record<string, unknown>;
    const before = oldText ?? old_string;
    const after = newText ?? new_string;
    if (typeof before !== "string" || typeof after !== "string") continue;
    found = true;
    const changed = changedLineCounts(before, after);
    stats.removed += changed.removed;
    stats.added += changed.added;
  }
  return found ? stats : null;
}

/** Per-path line counts of one apply_patch call, keyed by the path each file landed at. */
function readApplyPatchStats(input: Record<string, unknown> | undefined, result: ToolResultMessage): Map<string, LineStats> {
  const details = result.details;
  const files = (details && typeof details === "object" && !Array.isArray(details)
    ? applyPatchPreviewToFiles((details as Record<string, unknown>).preview)
    : null) ?? parseApplyPatchInput(getApplyPatchInputText(input));
  const stats = new Map<string, LineStats>();
  for (const file of files ?? []) {
    if (!file.newPath) continue;
    const prev = stats.get(file.newPath) ?? { added: 0, removed: 0 };
    const next = statsFromRows(file);
    stats.set(file.newPath, { added: prev.added + next.added, removed: prev.removed + next.removed });
  }
  return stats;
}

function isFileWritingToolName(toolName: string): boolean {
  return isWriteToolName(toolName) || isEditToolName(toolName);
}

function readToolPath(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  const value = input.file_path ?? input.path;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function writtenPathsFromFiles(files: SplitDiffFile[] | null): string[] {
  if (!files) return [];
  // Deletes have no newPath — they are not files this turn wrote.
  return files
    .map((file) => file.newPath)
    .filter((filePath): filePath is string => typeof filePath === "string" && filePath.length > 0);
}

function collectApplyPatchDeletePaths(input: Record<string, unknown> | undefined, details: unknown): Set<string> {
  const deleted = new Set<string>();
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const preview = (details as Record<string, unknown>).preview;
    if (preview && typeof preview === "object" && !Array.isArray(preview)) {
      const files = (preview as Record<string, unknown>).files;
      if (Array.isArray(files)) {
        for (const raw of files) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const entry = raw as { operation?: unknown; filePath?: unknown };
          if (entry.operation === "delete" && typeof entry.filePath === "string" && entry.filePath.length > 0) {
            deleted.add(entry.filePath);
          }
        }
      }
    }
  }
  for (const match of getApplyPatchInputText(input).matchAll(/^\*\*\* Delete File: (.+)$/gm)) {
    const filePath = (match[1] ?? "").trim();
    if (filePath) deleted.add(filePath);
  }
  return deleted;
}

/**
 * Collect the paths one apply_patch call actually wrote.
 *
 * Prefers `details.result.appliedFiles` (what landed, including rename
 * targets). Falls back to the applied-result preview, then the patch
 * document. Deletes are omitted — they are not files this turn wrote.
 * A returned failure with no `appliedFiles` writes nothing.
 */
function readApplyPatchPaths(input: Record<string, unknown> | undefined, result: ToolResultMessage | undefined): string[] {
  const details = result?.details;
  const deleted = collectApplyPatchDeletePaths(input, details);
  const applied = getApplyPatchAppliedFiles(details);
  if (applied) return applied.filter((filePath) => !deleted.has(filePath));
  if (applyPatchResultHasFailures(details)) return [];

  if (details && typeof details === "object" && !Array.isArray(details)) {
    const fromPreview = writtenPathsFromFiles(applyPatchPreviewToFiles((details as Record<string, unknown>).preview));
    if (fromPreview.length > 0) return fromPreview;
  }
  return writtenPathsFromFiles(parseApplyPatchInput(getApplyPatchInputText(input)));
}

/**
 * Collect the distinct files a single assistant turn actually wrote.
 *
 * Entries come from `write`/`edit`/`apply_patch` tool calls whose result arrived
 * and did not error — never from the reply text. A turn may also write files
 * through another tool: a codemode script calling `fs.writeFileSync` or a bash
 * command redirecting into a file. Those are collected too, flagged
 * `scripted`, and only when the target is a string literal at the call site (or
 * a variable the same script assigned one). A path the assistant merely
 * mentions in prose is not evidence that any file was touched, so it is not a
 * source here; the call's own arguments are the record of what happened.
 *
 * Paths are resolved against `cwd`, deduped, and kept in first-seen order;
 * line counts of repeated calls on one file are summed.
 */
export function extractTurnWrittenFiles(
  content: AssistantContentBlock[],
  toolResults: Map<string, ToolResultMessage> | undefined,
  cwd?: string,
): WrittenFile[] {
  const byPath = new Map<string, WrittenFile>();

  // Content is collected across a whole turn, so one malformed slot from a
  // session file or a late streaming delta must not take the chat down: gaps
  // become empty text blocks, which are not file-writing tools.
  const blocks = fillContentGaps(content);
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    if (!isFileWritingToolName(block.toolName) && !isApplyPatchToolName(block.toolName)) continue;

    const result = toolResults?.get(block.toolCallId);
    if (!result || result.isError) continue;

    const isPatch = isApplyPatchToolName(block.toolName);
    const rawPaths = isPatch
      ? readApplyPatchPaths(block.input, result)
      : [readToolPath(block.input)];
    const patchStats = isPatch ? readApplyPatchStats(block.input, result) : null;

    for (const rawPath of rawPaths) {
      if (!rawPath) continue;

      // Tool arguments are filesystem paths, not hrefs: preserve characters such
      // as #, ?, and :digits that have special meaning in links and source refs.
      const filePath = resolveLocalFilePath(rawPath, cwd);
      if (!filePath) continue;

      let entry = byPath.get(filePath);
      if (!entry) {
        entry = { filePath };
        byPath.set(filePath, entry);
      }
      const stats = patchStats ? patchStats.get(rawPath) : readWriteEditStats(block.toolName, block.input, result);
      if (stats) {
        entry.added = (entry.added ?? 0) + stats.added;
        entry.removed = (entry.removed ?? 0) + stats.removed;
      }
    }
  }

  // A write the turn's own scripts made: same deduplicated list, real calls win,
  // and anything the scan cannot resolve is dropped rather than guessed.
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    if (isFileWritingToolName(block.toolName) || isApplyPatchToolName(block.toolName)) continue;
    const result = toolResults?.get(block.toolCallId);
    if (!result || result.isError) continue;
    for (const filePath of collectScriptedWritePaths(collectScriptTexts(block.input), cwd)) {
      if (byPath.has(filePath)) continue;
      byPath.set(filePath, { filePath, scripted: true });
    }
  }

  return [...byPath.values()];
}

// ---------------------------------------------------------------------------
// Scripted writes: files a turn changed through a tool other than
// write/edit/apply_patch — a codemode script's fs calls, a bash command's
// redirect or tee. Only unambiguous signals count, and only a path that is a
// string literal at the call site (or a variable the same script assigned one)
// is resolved; everything else is dropped.
// ---------------------------------------------------------------------------

/** Node's file-writing entry points, with the first argument up to a comma or paren. */
const NODE_WRITE_CALL_RE = /\b(?:fs|fsp|fs\.promises)?\.?(writeFileSync|writeFile|appendFileSync|appendFile|copyFileSync|copyFile|createWriteStream)\s*\(([^,)]*)/g;
/** A shell output redirect ("> file", ">> file"), never "=>" or ">=". */
const SHELL_REDIRECT_RE = /(^|[\s;&|(:])>{1,2}(?!=)\s*("|')?([^\s"'|&;<>()]+)\2/g;
/** `tee [-a] file`: the first non-flag argument. */
const TEE_RE = /\btee\s+(?:-{1,2}[A-Za-z][\w-]*\s+)*("|')?([^\s"';|&<>]+)\1/g;
/** Only the argument fields that hold code or a command — not descriptions. */
const SCRIPT_FIELD_RE = /^(code|command|cmd|script|shell)$/i;

/** Every code/command string inside a tool call's arguments. */
function collectScriptTexts(input: unknown, depth = 0): string[] {
  if (depth > 3 || input === null || typeof input !== "object") return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (SCRIPT_FIELD_RE.test(key)) out.push(value);
    } else if (value && typeof value === "object") {
      out.push(...collectScriptTexts(value, depth + 1));
    }
  }
  return out;
}

/** A quoted string literal at the start of the text, or null. */
function stringLiteralAt(text: string): string | null {
  const match = /^\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/.exec(text);
  if (!match) return null;
  const value = (match[2] ?? "").replace(/\\(["'\\])/g, "$1");
  return value.length > 0 ? value : null;
}

/** The string literal assigned to a const/let/var in the same script, or null. */
function literalAssignedTo(script: string, identifier: string): string | null {
  const escaped = identifier.replace(/\$/g, "\\$");
  const re = new RegExp("(?:const|let|var)\\s+" + escaped + "\\s*=\\s*(['\"`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1");
  const match = re.exec(script);
  if (!match) return null;
  const value = match[2] ?? "";
  return value.length > 0 && !value.includes(String.fromCharCode(36) + "{") ? value : null;
}

/** The path one write call's first argument names, when it is a literal. */
function resolveScriptedCallTarget(script: string, firstArg: string): string | null {
  const literal = stringLiteralAt(firstArg);
  if (literal) return literal;
  const identifier = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(firstArg);
  if (identifier) return literalAssignedTo(script, identifier[1] ?? "");
  return null;
}

/** A raw path worth resolving: a file, not a directory, glob, or expansion. */
function plausibleScriptPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "-") return null;
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return null;
  if (trimmed.startsWith("$") || trimmed.startsWith("/dev/")) return null;
  if (/[$*?{}()[\]!]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Every file the given scripts write, resolved against `cwd`, deduped, in
 * first-seen order. Unresolvable targets are dropped.
 */
export function collectScriptedWritePaths(scripts: string[], cwd?: string): string[] {
  const raw: string[] = [];
  for (const script of scripts) {
    for (const match of script.matchAll(NODE_WRITE_CALL_RE)) {
      const target = resolveScriptedCallTarget(script, match[2] ?? "");
      if (target) raw.push(target);
    }
    for (const match of script.matchAll(SHELL_REDIRECT_RE)) {
      const target = match[3];
      if (target) raw.push(target);
    }
    for (const match of script.matchAll(TEE_RE)) {
      const target = match[2];
      if (target) raw.push(target);
    }
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of raw) {
    const plausible = plausibleScriptPath(rawPath);
    if (!plausible) continue;
    const filePath = resolveLocalFilePath(plausible, cwd);
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    resolved.push(filePath);
  }
  return resolved;
}
