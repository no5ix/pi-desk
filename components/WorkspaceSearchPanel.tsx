"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceSearch } from "@/hooks/useWorkspaceSearch";
import {
  refusalLabel,
  type FileMatchRow,
  type ReplaceResponse,
  type StatusNotice,
} from "@/lib/workspace-search";
import type { Match } from "@/lib/text-search";

/**
 * Find and replace across the workspace, in the explorer's search area.
 *
 * The shape follows JetBrains' Find in Files: a query row with the three switches
 * (case, word, expression), file filters, one row per match with its line number
 * and the line's text, and a replace row whose button asks once and confirms.
 *
 * Two rules the panel keeps to:
 *
 * - **The editor owns an open buffer.** A file the panel is showing with unsaved
 *   edits is never written: the paths of the dirty tabs travel with the replace,
 *   the route refuses them, and the refusal is listed under its own name. Inside
 *   the open file, the editor's own Find and Replace (Cmd/Ctrl+F) edits the buffer
 *   and its dirty dot, which is the only way a replacement can respect a draft.
 * - **A refusal is news.** A replace that wrote 4 files and refused 1 says so, and
 *   lists the one. "Done" over a refused file is how a search-and-replace becomes
 *   the bug report.
 */

interface Props {
  cwd: string | null;
  /** A folder whose row menu started the search; only what sits under it is listed. */
  scope: string | null;
  /** The paths of tabs holding unsaved buffers. A replace refuses these files. */
  getDirtyPaths: () => string[];
  /** Open a result: the file at the line the match is on. */
  onOpenResult: (absolutePath: string, relativePath: string, line: number) => void;
  onClose: () => void;
  /** The dirty tab that shows this file, so a row can say "unsaved here". */
  isDirtyPath: (absolutePath: string) => boolean;
}

/** The three switches, in the order every search box of this shape lists them. */
const OPTION_KEYS = [
  { key: "caseSensitive" as const, label: "Aa", title: "search.caseSensitive" },
  { key: "wholeWord" as const, label: "W", title: "search.wholeWord" },
  { key: "regex" as const, label: ".*", title: "search.regex" },
];

/**
 * The accelerator that raises this box, as the machine in front of the reader writes
 * it: `⌥⇧F` on a Mac, `Alt+Shift+F` elsewhere. The row under the fields that used to
 * say this is gone — it spoke of the editor's ⌘F inside a box that is not the editor —
 * so the field names its own key, where the eye already is.
 */
function workspaceSearchAccelerator(): string {
  const platform = typeof navigator === "undefined" ? "" : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/.test(platform) ? "⌥⇧F" : "Alt+Shift+F";
}

function Notice({ notice }: { notice: StatusNotice }) {
  const { t } = useI18n();
  return <>{t(notice.key, notice.params)}</>;
}

/**
 * The two replace glyphs, in the shape the editor's own Find widget uses: an arrow
 * coming down into a card. One card and one arrow is one occurrence; the second card
 * and the second arrow is every one. Text is no use here — the row is a narrow one
 * under a field, and the two presses are distinguished by what they touch, not by a
 * word. (Monaco draws the same pair from its codicon font, which lives inside the
 * editor's sheet: the panel sits in the file list, where that font is not loaded, so
 * the glyph is drawn here in the app's stroke language.)
 */
function ReplaceOneIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.2 1.5v3.4" />
      <path d="M4.4 3.3 6.2 5.1 8 3.3" />
      <rect x="1.8" y="5.9" width="12.4" height="8.1" rx="1.7" />
    </svg>
  );
}

function ReplaceAllIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.3 1.5v3.2" />
      <path d="M2.8 3.2 4.3 4.7 5.8 3.2" />
      <path d="M10.3 1.5v3.2" />
      <path d="M8.8 3.2 10.3 4.7 11.8 3.2" />
      <rect x="1.4" y="5.7" width="7.4" height="8.3" rx="1.6" />
      <rect x="9.6" y="5.7" width="5" height="8.3" rx="1.6" />
    </svg>
  );
}

/** One result row: the line number, the line, and the match inside it. */
function MatchRow({ match, file, onOpen }: {
  match: Match;
  file: FileMatchRow;
  onOpen: () => void;
}) {
  const before = match.preview.slice(0, match.previewColumn - 1);
  const hit = match.preview.slice(match.previewColumn - 1, match.previewColumn - 1 + match.matchText.length);
  const after = match.preview.slice(match.previewColumn - 1 + match.matchText.length);
  return (
    <button
      type="button"
      className="workspace-search-match"
      onClick={onOpen}
      title={`${file.path}:${match.line}`}
    >
      <span className="workspace-search-match-line">{match.line}</span>
      <span className="workspace-search-match-text">
        {before}
        <span className="workspace-search-match-hit">{hit}</span>
        {after}
      </span>
    </button>
  );
}

export function WorkspaceSearchPanel({ cwd, scope, getDirtyPaths, onOpenResult, onClose, isDirtyPath }: Props) {
  const { t } = useI18n();
  const search = useWorkspaceSearch({ cwd, scope, getDirtyPaths });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const activeFilters = [search.options.include, search.options.exclude].filter((value) => value.trim()).length;
  const queryFieldRef = useRef<HTMLInputElement | null>(null);

  // The box opened, the caret belongs to it. The explorer leaves the field alone
  // in this mode, and a search you have to click into is a search you don't use.
  useEffect(() => {
    const field = queryFieldRef.current;
    if (!field) return;
    const timer = window.setTimeout(() => field.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);

  const totalFiles = search.files.length;
  const canReplace = totalFiles > 0 && search.replacement.length > 0 && search.query.trim().length > 0;
  // The single replacement's target: the row at the top of the list, named in the
  // glyph's tip so the press says which file it touches before it touches it.
  const firstFile = search.files[0] ?? null;
  const firstFileName = firstFile ? (firstFile.path.split("/").pop() || firstFile.path) : "";
  const canReplaceOne = canReplace && firstFile !== null;
  // A press that is still on the disk owns the row: two presses of one glyph write
  // twice against fingerprints the first press already invalidated.
  const replaceBusy = search.replace.status === "working";

  const openMatch = useCallback((file: FileMatchRow, match: Match) => {
    onOpenResult(file.absPath ?? file.path, file.path, match.line);
  }, [onOpenResult]);

  /** The file row: the file itself, at its first match. */
  const openFile = useCallback((file: FileMatchRow) => {
    const first = file.matches[0];
    onOpenResult(file.absPath ?? file.path, file.path, first ? first.line : 1);
  }, [onOpenResult]);

  const runReplace = useCallback(() => {
    if (!canReplace) return;
    if (!confirmReplace) {
      // A replace all writes every file the search found. One press says what it
      // will do, the press after it does it.
      setConfirmReplace(true);
      return;
    }
    setConfirmReplace(false);
    void search.replaceAll();
  }, [canReplace, confirmReplace, search]);

  /** One occurrence, in the top row's file. A press that writes one place needs no confirm. */
  const runReplaceOne = useCallback(() => {
    if (!canReplaceOne) return;
    setConfirmReplace(false);
    void search.replaceOne();
  }, [canReplaceOne, search]);

  const notices = useMemo(() => search.notices, [search.notices]);

  return (
    <div
      className="workspace-search"
      onKeyDown={(event) => {
        // Closing this panel is the whole gesture: the key is taken, so the app's global Esc
        // does not stop a run behind the panel the reader was dismissing.
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="workspace-search-query-row">
        <input
          ref={queryFieldRef}
          className="workspace-search-input"
          value={search.query}
          onChange={(event) => search.setQuery(event.target.value)}
          placeholder={`${t("search.contentPlaceholder")} (${workspaceSearchAccelerator()})`}
          aria-label={t("sidebar.searchInFiles")}
        />
        <div className="workspace-search-options" role="group" aria-label={t("search.options")}>
          {OPTION_KEYS.map((option) => (
            <button
              key={option.key}
              type="button"
              className={`workspace-search-option${search.options[option.key] ? " is-active" : ""}`}
              title={t(option.title)}
              aria-label={t(option.title)}
              aria-pressed={search.options[option.key]}
              onClick={() => search.toggleOption(option.key)}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            className={`workspace-search-option workspace-search-filters${filtersOpen || activeFilters > 0 ? " is-active" : ""}`}
            title={t(activeFilters > 0 ? "search.filtersActive" : "search.filters", { count: activeFilters })}
            aria-label={t("search.filters")}
            aria-pressed={filtersOpen}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            {activeFilters > 0 ? activeFilters : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>}
          </button>
        </div>
      </div>

      {filtersOpen && (
        <div className="workspace-search-filters-row">
          <input
            className="workspace-search-filter-input"
            value={search.options.include}
            onChange={(event) => search.setInclude(event.target.value)}
            placeholder={t("search.includePlaceholder")}
            aria-label={t("search.include")}
          />
          <input
            className="workspace-search-filter-input"
            value={search.options.exclude}
            onChange={(event) => search.setExclude(event.target.value)}
            placeholder={t("search.excludePlaceholder")}
            aria-label={t("search.exclude")}
          />
        </div>
      )}

      <div className="workspace-search-replace-row">
        <input
          className="workspace-search-input workspace-search-replace-input"
          value={search.replacement}
          onChange={(event) => search.setReplacement(event.target.value)}
          placeholder={t("search.replacePlaceholder")}
          aria-label={t("search.replaceWith")}
        />
        {confirmReplace ? (
          <div className="workspace-search-confirm">
            <button type="button" className="workspace-search-button is-danger" onClick={runReplace} disabled={!canReplace}>
              {t("search.replaceAllConfirm", { files: totalFiles })}
            </button>
            <button type="button" className="workspace-search-button" onClick={() => setConfirmReplace(false)}>
              {t("search.cancel")}
            </button>
          </div>
        ) : (
          <div className="workspace-search-replace-actions" role="group" aria-label={t("search.replaceActions")}>
            <button
              type="button"
              className="workspace-search-icon-button workspace-search-replace-one"
              onClick={runReplaceOne}
              disabled={!canReplaceOne || replaceBusy}
              title={t("search.replaceOneHint", { file: firstFileName })}
              aria-label={t("search.replaceOne")}
            >
              <ReplaceOneIcon />
            </button>
            <button
              type="button"
              className="workspace-search-icon-button workspace-search-replace-all"
              onClick={runReplace}
              disabled={!canReplace || replaceBusy}
              title={t("search.replaceAllHint", { files: totalFiles })}
              aria-label={t("search.replaceAll")}
            >
              <ReplaceAllIcon />
            </button>
          </div>
        )}
      </div>

      {search.queryNotice && (
        <div className="workspace-search-notice is-warning" role="alert">
          <Notice notice={search.queryNotice} />
        </div>
      )}

      {search.status === "searching" && (
        <div className="workspace-search-notice" role="status">{t("search.searching")}</div>
      )}

      {search.failure && (
        <div className="workspace-search-notice is-danger" role="alert">
          <Notice notice={search.failure} />
        </div>
      )}

      {search.replace.status === "working" && (
        <div className="workspace-search-notice" role="status">{t("search.replacing")}</div>
      )}

      {search.replace.notice && (
        <div className={`workspace-search-notice${search.replace.refused.length > 0 ? " is-warning" : ""}`} role="status">
          <Notice notice={search.replace.notice} />
        </div>
      )}

      {search.replace.refused.length > 0 && (
        <ul className="workspace-search-refusals">
          {search.replace.refused.map((refusal: ReplaceResponse["refused"][number]) => (
            <li key={`${refusal.path}:${refusal.reason}`}>
              <span className="workspace-search-refusal-path">{refusal.path}</span>
              <span className="workspace-search-refusal-reason">{t(refusalLabel(refusal.reason))}</span>
            </li>
          ))}
        </ul>
      )}

      {notices.map((notice, index) => (
        <div
          key={`${notice.key}:${index}`}
          className={`workspace-search-notice${notice.key === "search.matchesTruncated" || notice.key === "search.listingTruncated" ? " is-warning" : ""}`}
          role="status"
        >
          <Notice notice={notice} />
        </div>
      ))}

      {search.files.length > 0 && (
        <div className="workspace-search-results">
          {search.files.map((file) => (
            <div className="workspace-search-file" key={file.path}>
              <button
                type="button"
                className="workspace-search-file-head"
                onClick={() => openFile(file)}
                title={`${file.path} — ${t("search.openFileHint")}`}
              >
                <span className="workspace-search-file-name">{file.path.split("/").pop()}</span>
                <span className="workspace-search-file-dir">
                  {file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "."}
                </span>
                <span className="workspace-search-file-count">{t("search.matchCount", { count: file.count })}</span>
                {isDirtyPath(file.absPath ?? file.path) && (
                  <span className="workspace-search-file-dirty" title={t("search.refusal.dirty")}>●</span>
                )}
              </button>
              {file.matches.map((match) => (
                <MatchRow
                  key={`${file.path}:${match.start}`}
                  match={match}
                  file={file}
                  onOpen={() => openMatch(file, match)}
                />
              ))}
              {file.truncated && (
                <div className="workspace-search-file-more">{t("search.fileTruncated", { count: file.count })}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {search.status === "ready" && !search.failure && !search.queryNotice && search.files.length === 0 && (
        <div className="workspace-search-empty">{t("search.noResults")}</div>
      )}
    </div>
  );
}
