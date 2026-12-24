"use client";

import { useEffect, useState } from "react";
import { useFileContextMenu } from "@/hooks/useFileContextMenu";
import { useI18n } from "@/hooks/useI18n";
import { encodeFilePathForApi, getFileName } from "@/lib/file-paths";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons";

export function LineStats({ added, removed }: { added?: number; removed?: number }) {
  if (added === undefined && removed === undefined) return null;
  return (
    <span className="turn-files-stats">
      <span className="turn-files-added">+{added ?? 0}</span>
      <span className="turn-files-removed">−{removed ?? 0}</span>
    </span>
  );
}

function Chevron({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4.5 2.5 8 6 4.5 9.5" />
    </svg>
  );
}

/**
 * Paths of `filePaths` the files API reports as gone. A turn's written files
 * are history: a later command (a skill's render step cleaning its draft, a
 * `git checkout`) can remove one, and the row should say so before it is
 * clicked. Only a 404 counts; any other answer leaves the row as it was.
 */
function useMissingFiles(filePaths: string[], sessionId?: string): Set<string> {
  const [missing, setMissing] = useState<Set<string>>(() => new Set());
  const key = filePaths.join("\n");
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    Promise.all(key.split("\n").map(async (filePath) => {
      const params = new URLSearchParams({ type: "meta" });
      if (sessionId) params.set("sessionId", sessionId);
      try {
        const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?${params}`, { signal: controller.signal });
        return response.status === 404 ? filePath : null;
      } catch {
        return null;
      }
    })).then((results) => {
      if (controller.signal.aborted) return;
      setMissing(new Set(results.filter((filePath): filePath is string => filePath !== null)));
    });
    return () => controller.abort();
  }, [key, sessionId]);
  return missing;
}

/** The turn's totals over the files that reported numbers. One place, because the finished
 *  turn's card and the Task Progress card's files panel count the same files and must not
 *  drift on the third copy of the reduce. */
export function sumLineStats(files: WrittenFile[]): { added: number; removed: number; counted: number } {
  const counted = files.filter((file) => file.added !== undefined || file.removed !== undefined);
  return {
    added: counted.reduce((sum, file) => sum + (file.added ?? 0), 0),
    removed: counted.reduce((sum, file) => sum + (file.removed ?? 0), 0),
    counted: counted.length,
  };
}

/** The card's rows, out of the card. The Task Progress card's "Edited files" panel lists the
 *  same live files with the same rows, the same missing-file probe and the same context menu:
 *  the two hosts are one row recipe, never a copy of the markup. It carries the clipping inner
 *  (`.turn-files-list-inner`) and nothing that animates — the host owns the folding track
 *  (`.turn-files-list` in this card, `.task-progress-body` in that one). */
export function TurnWrittenFilesList({ files, sessionId, onOpenFile }: {
  files: WrittenFile[];
  /** Opens one file's diff; `sessionId` is the session that wrote it. */
  onOpenFile?: (filePath: string, sessionId?: string) => void;
  sessionId?: string;
}) {
  const { t } = useI18n();
  const showFileMenu = useFileContextMenu(onOpenFile
    ? (filePath: string) => { onOpenFile(filePath, sessionId); }
    : undefined);
  const missing = useMissingFiles(files.map((file) => file.filePath), sessionId);
  return (
    <div className="turn-files-list-inner">
      {files.map(({ filePath, added, removed, scripted }) => {
        const name = getFileName(filePath);
        const isMissing = missing.has(filePath);
        return (
          <button
            key={filePath}
            type="button"
            className={`turn-files-row${isMissing ? " is-missing" : ""}`}
            title={isMissing ? `${filePath}\n${t("files.notFound")}` : filePath}
            aria-label={t("chat.openWrittenFile", { name })}
            onClick={() => onOpenFile?.(filePath, sessionId)}
            onContextMenu={(event) => showFileMenu(event, { filePath })}
          >
            <span className="turn-files-icon">{getFileIcon(name, 14)}</span>
            <span className="turn-files-name">{name}</span>
            {scripted && <span className="turn-files-scripted">{t("chat.writtenFileScripted")}</span>}
            {isMissing && <span className="turn-files-missing">{t("chat.writtenFileMissing")}</span>}
            <LineStats added={added} removed={removed} />
            <Chevron className="turn-files-row-chevron" />
          </button>
        );
      })}
    </div>
  );
}

/**
 * Card under a turn's reply listing the files it actually wrote, with the
 * lines each one gained and lost. A row opens the diff the session made to that
 * file in the preview pane (`onOpenFile` names the session, so the panel shows
 * the recorded hunks rather than the file as it stands); right-click offers the
 * native Open / Open With / Reveal menu. Entries come from the turn's successful
 * `write`/`edit`/`apply_patch` tool calls — the reply text is never scanned for
 * paths. Rows whose file has since been removed are marked; clicking one still
 * opens the viewer, which explains it.
 */
export function TurnWrittenFiles({ files, onOpenFile, sessionId, defaultExpanded = false }: {
  files: WrittenFile[];
  /** Opens one file's diff; `sessionId` is the session that wrote it. */
  onOpenFile?: (filePath: string, sessionId?: string) => void;
  sessionId?: string;
  /**
   * The card is folded by default, on every device and in every host — the live card
   * above the composer, a finished turn's card in the report's footer, and the card a
   * cut-short turn gets under its blocks. The header is the summary (the count and the
   * line totals), and one click reveals the rows: a 37-file turn must not push 37 rows
   * into the transcript the reader is reading. A caller that has a reason to start open
   * passes true.
   */
  defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (files.length === 0) return null;

  const totals = sumLineStats(files);

  return (
    <div className="turn-files-card" aria-label={t("chat.filesWritten")}>
      <button
        type="button"
        className="turn-files-header collapsible-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <svg className="turn-files-header-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
          <rect x="1.5" y="1.5" width="11" height="11" rx="2" />
          <path d="M7 3.8v4M5 5.8h4M5 10h4" />
        </svg>
        <span className="turn-files-title">
          {files.length === 1 ? t("chat.filesEditedOne") : t("chat.filesEditedMany", { count: files.length })}
        </span>
        {totals.counted > 0 && <LineStats added={totals.added} removed={totals.removed} />}
        <Chevron className="turn-files-chevron" />
      </button>
      {/* The rows stay in the DOM and the list animates: `grid-template-rows: 0fr → 1fr`
          with a clipping child is the one height-to-auto transition every engine in this
          app animates (Chromium, WebKit, Firefox) — `interpolate-size`/`calc-size()` are
          Chromium-only, so the collapse would jump on the desktop's WKWebView and on a
          phone. A collapsed list is `inert`, so its rows leave the tab order and the
          accessibility tree while they are clipped away. */}
      <div className={`turn-files-list${expanded ? " is-open" : ""}`} inert={!expanded}>
        <TurnWrittenFilesList files={files} sessionId={sessionId} onOpenFile={onOpenFile} />
      </div>
    </div>
  );
}
