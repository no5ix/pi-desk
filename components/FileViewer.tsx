"use client";

import { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo, type ComponentPropsWithoutRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import {
  createElement as renderSyntaxNode,
  type SyntaxHighlighterProps,
} from "react-syntax-highlighter";
import { SyntaxHighlighter } from "@/lib/syntax-highlighting";
import { calmCodeTheme, markdownCodeTheme } from "@/lib/code-theme";
import { CodeEditor, type CodeEditorHandle } from "./CodeEditor";
import { openGitHubBlamePage } from "./git/git-api";
import {
  IndentMenuButton,
  LanguageMenuButton,
  indentMenuTitle,
  type EditorLanguageOption,
} from "./EditorDocumentMenus";
import {
  convertIndentation,
  trimTrailingWhitespace,
  type IndentSetting,
} from "@/lib/editor/document-settings";
import { languageForPath } from "@/lib/editor/language";
import { isEditableExtension } from "@/lib/editor/language";
import {
  baseFromStamp,
  createAutoSave,
  type AutoSaveBase,
  type AutoSaveBaseInput,
  type AutoSaveDocument,
  type AutoSaveWriteResult,
} from "@/lib/editor/auto-save";
import { readEditorAutoSave, subscribeEditorAutoSave } from "@/lib/editor/auto-save-settings";
import { readOutcomeOf, type ReadReason } from "@/lib/editor/document-sync";
import { currentPlatform, parseKeybinding } from "@/lib/editor/settings/keys";
import { piDeskChords } from "@/lib/editor/settings/apply";
import { SOURCE_HIGHLIGHT_MAX_LINES, sourceHighlightWindow } from "@/lib/source-highlight-window";
import { perf } from "@/lib/perf-marks";
import ReactMarkdown from "react-markdown";
import {
  DOCX_PREVIEW_MAX_BYTES,
  getFileExt,
  isAudioPath,
  isDocumentPreviewPath,
  isImagePath,
  isVideoPath,
} from "@/lib/file-types";
import { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { parseMarkdownHeadings, type MarkdownHeading } from "@/lib/markdown";
import { DelimitedTable } from "./DelimitedTable";
import { subscribeFileWatch } from "@/lib/file-watch-channel";
import { isDelimitedTablePath } from "@/lib/delimited-table";
import { parsePdfPageFragment, resolveLocalFileHref, shouldOpenLocalFileInApp } from "@/lib/file-links";
import { usableImageSrc } from "@/lib/image-src";
import { parseFrontmatter } from "@/lib/frontmatter";
import { markdownImageAddress, markdownPreviewRehypePlugins, markdownPreviewRemarkPlugins, markdownUrlTransform, normalizeDisplayMath } from "@/lib/markdown";
import { CodeBlock, MermaidBlock } from "./MermaidBlock";
import { FrontmatterCard } from "./FrontmatterCard";
import { DiffView } from "./DiffView";
import { MonacoDiffView, preloadMonacoDiffForPaths } from "./MonacoDiffView";
import { MarkdownMenuButton } from "./MarkdownMenuButton";
import type { GitFileDiffResponse, SessionFileDiffResponse } from "@/lib/git-types";
import { getFileIcon } from "./FileIcons";
import { FileSaveIcon, type FileViewModeGlyph } from "./FileViewModeIcons";
import { FileViewModeMenu } from "./FileViewModeMenu";
import { useI18n } from "@/hooks/useI18n";
import { COARSE_POINTER_QUERY } from "@/hooks/useIsMobile";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { getDesktopPlatform } from "@/lib/desktop-window";
import { isTauriDesktop } from "@/lib/desktop-updater";
import { revealLabelKey } from "@/lib/file-context-menu";
import { appNotify } from "@/lib/notification-store";
import {
  enabledFileDisplayMode,
  fallbackFileDisplayMode,
  isFileDisplayModeEnabled,
  offeredFileDisplayModes,
  resolveFileViewerHost,
  resolveInitialFileDisplayMode,
  resolveInitialWrapLines,
  SOURCE_VIEW_ENABLED,
  type FileViewerDisplayMode as DisplayMode,
  type FileViewerHost,
  type FileViewerState,
} from "@/lib/file-viewer-state";
import { errorMessage } from "@/lib/errors";

export type { FileViewerCommands, FileViewerState } from "@/lib/file-viewer-state";

/**
 * The Markdown preview's renderers, at module scope on purpose.
 *
 * ReactMarkdown renders through the *types* in its `components` map. A map built
 * inside the render hands it new function types on every render, React unmounts
 * the whole document and mounts a new one, and a reader watches the images
 * re-load and the scroll position jump each time the panel's state ticks — a
 * save, a watcher event, the save-status chip. Built once, with the values the
 * renderers need read from a context, a re-render patches the document in place:
 * an `<img>` keeps its node, so its bytes are fetched once.
 */
interface MarkdownPreviewScope {
  cwd: string | null;
  /** The folder the document lives in — where a relative image or link points. */
  markdownDirectory: string;
  sourceSessionId?: string | null;
  onOpenFile?: (path: string, page?: number) => void;
  deferCodeHighlight: boolean;
}

const MARKDOWN_PREVIEW_ROOT: MarkdownPreviewScope = { cwd: null, markdownDirectory: "", deferCodeHighlight: false };
const fileViewerScrollRoot = (element: Element): Element | null => element.closest(".file-viewer-content");
const MarkdownPreviewScopeContext = createContext<MarkdownPreviewScope>(MARKDOWN_PREVIEW_ROOT);

function MarkdownPreviewCode(props: { className?: string; children?: ReactNode }) {
  const { className, children, ...rest } = props;
  delete (rest as { node?: unknown }).node;
  const { deferCodeHighlight } = useContext(MarkdownPreviewScopeContext);
  const lang = className?.replace("language-", "").toLowerCase() ?? "";
  const raw = String(children);
  const isBlock = className?.includes("language-") || raw.includes("\n");
  if (isBlock) {
    if (lang === "mermaid") {
      return <MermaidBlock code={raw.replace(/\n$/, "")} defaultPreview nearViewportRoot={fileViewerScrollRoot} />;
    }
    return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} deferHighlight={deferCodeHighlight} />;
  }
  return <code className={className} {...rest}>{children}</code>;
}

/** A code block draws its own frame, so the `pre` around it steps aside. */
function MarkdownPreviewPre({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MarkdownPreviewLink(props: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const { href, children, ...rest } = props;
  delete (rest as { node?: unknown }).node;
  const { cwd, markdownDirectory, onOpenFile } = useContext(MarkdownPreviewScopeContext);
  const linkedFile = onOpenFile && href
    ? resolveLocalFileHref(href, markdownDirectory, cwd ?? markdownDirectory)
    : null;
  if (!linkedFile || !onOpenFile) {
    return <a href={href} {...rest}>{children}</a>;
  }
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!shouldOpenLocalFileInApp(event)) return;
    event.preventDefault();
    onOpenFile(linkedFile, parsePdfPageFragment(href) ?? undefined);
  };
  return <a href={href} {...rest} onClick={handleClick}>{children}</a>;
}

function MarkdownPreviewImage(props: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  const { src, alt, ...rest } = props;
  delete (rest as { node?: unknown }).node;
  const { cwd, markdownDirectory, sourceSessionId } = useContext(MarkdownPreviewScopeContext);
  const imagePath = typeof src === "string"
    ? resolveLocalFileHref(src, markdownDirectory, cwd ?? markdownDirectory)
    : null;
  // A path inside the project is served by the file API; a remote one loads as
  // written. The URL has no revision in it, so the same document asks for the
  // same bytes — a re-render must not look like a reload. A document that names
  // no target (`![]()`, `![]( )`, `![]("")`) gets no image at all: an empty `src`
  // is the page's own URL, so the browser would fetch the app's HTML into the
  // element. Both guards apply — `usableImageSrc` drops a src that is empty,
  // blank or absent, `markdownImageAddress` drops a target the URL transform
  // cannot serve (a `data:` URL) — and a reference with nothing behind it draws
  // nothing.
  const imageSrc = imagePath
    ? getFileApiUrl(imagePath, "read", sourceSessionId)
    : (typeof src === "string" ? src : undefined);
  const address = markdownImageAddress(usableImageSrc(imageSrc) ?? undefined);
  if (!address) return null;
  // Dynamic local paths are served directly by the file API.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={address} alt={alt ?? ""} loading="lazy" {...rest} />;
}

const MARKDOWN_PREVIEW_COMPONENTS = {
  code: MarkdownPreviewCode,
  pre: MarkdownPreviewPre,
  a: MarkdownPreviewLink,
  img: MarkdownPreviewImage,
};

interface Props {
  filePath: string;
  cwd?: string;
  sourceSessionId?: string | null;
  /**
   * A session whose recorded `write` / `edit` / `apply_patch` calls touched this
   * file. The diff view then shows what that session changed, which a git diff
   * cannot: the agent's change may already be committed, and the `Edited files`
   * card's counts are the session's own.
   */
  diffSessionId?: string | null;
  /** The commit whose change to this file the Diff mode shows. */
  diffCommitSha?: string | null;
  /**
   * The other file of a "Select for Compare" pair. The Diff mode then reads
   * `/api/files/compare` (the two files as they are on disk) instead of the
   * working tree's diff, and the tab is the comparison — of a file with itself
   * against the repository, which is what a committed clean file cannot be.
   */
  compareWith?: string | null;
  onOpenFile?: (filePath: string, page?: number) => void;
  onMentionLines?: (relativePath: string, startLine: number, endLine: number) => void;
  /** Insert this file's relative path into the chat input (@ mention). */
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  gitRefreshKey?: number;
  initialDisplayMode?: DisplayMode;
  /** PDF page to open on first render (`#page=N` from a markdown link). */
  initialPage?: number;
  /**
   * Scroll to this line when the file is on screen: a workspace search result the
   * reader clicked. It is a one-shot instruction, not a mode — the tab records it,
   * the viewer obeys it, and the reader's own scroll position is kept afterwards.
   */
  revealLine?: number;
  /**
   * Which reveal request asked for that line. The line is the address, the token
   * is the asking: the same result clicked twice is two jumps, and a file that is
   * already the active tab still moves.
   */
  revealToken?: number;
  initialState?: FileViewerState;
  onStateChange?: (state: FileViewerState) => void;
  /** Keep expensive preview work suspended while the containing panel is closed. */
  previewEnabled?: boolean;
  watchEnabled?: boolean;
  /**
   * Unsaved edits, reported to the tab that owns this viewer: the tab shows a
   * dot, and closing it asks first. The viewer owns the buffer; the shell owns
   * the tabs, so this is the only channel between them.
   */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * The buffer the tab holds, and the channel that keeps it. The shell renders
   * one viewer at a time, so a tab switch unmounts this component: the draft
   * lives in the tab record, and comes back here on the way in.
   */
  initialDraft?: string | null;
  onDraftChange?: (draft: string | null) => void;
  /**
   * A buffer with no path on disk (the `Untitled-1` tab). Nothing is read,
   * watched, diffed or auto-saved: the buffer **is** the document, the view
   * opens in the editor, and Cmd/S+S asks the shell to write the buffer where
   * the reader points — the app's own folder window, then its own name field,
   * then the server's write, never an operating system sheet.
   */
  untitled?: boolean;
  /** The tab's own name (`Untitled-1`), shown where a file shows its path. */
  untitledName?: string;
  /**
   * The shell's "Save As": the app's two windows, the write, and the answer to
   * "was it written?" — `false` while a window is still open is the truth, and
   * the buffer keeps its unsaved mark through it.
   */
  onSaveAs?: () => Promise<boolean>;
  /**
   * The shell's **write** for a document the server cannot reach: the file the
   * browser picked, whose live handle the shell holds (`lib/browser-save.ts`).
   *
   * With a writer, a picked file is an ordinary document: the auto-save machine owns
   * its rhythm, `Cmd/S+S` writes the file the reader chose, and no panel and no copy
   * is involved. The viewer cannot do that write itself — the handle is the shell's,
   * keyed by tab id — so the shell hands over the act and its answer, and the machine
   * judges the answer like any other: `ok`, and the reason when it is not.
   *
   * Without one there is nothing to write to (Safari and Firefox never give a handle,
   * and a reload drops the handles the page had), so the gesture stays the shell's Save
   * As and the buffer is never auto-saved: naming a document's place is a decision.
   */
  onWriteDocument?: (content: string) => Promise<{ ok: boolean; message?: string }>;
  /**
   * What the shell's write is called, in the reader's language.
   *
   * A scratch buffer's write opens the app's folder window and its name field and
   * picks a place, and the word for
   * that is "Save As". A file the browser picked, on a browser that handed over a
   * handle, writes that file where it lies, and the word for that is "Save" — a
   * control that says "Save As" while it overwrites the open file teaches the
   * reader to fear the control. The shell knows which document this is
   * (`lib/editor/document-persistence.ts`); the viewer only says the word.
   */
  saveLabelKey?: "files.save" | "files.saveAs";
  /**
   * The document's identity, handed to the editor: its text buffer, its language, its
   * indentation and its scroll position are keyed by this, and the key cannot be the
   * path for a buffer that has none. The shell passes the tab's id.
   */
  documentKey?: string;
  /**
   * The syntax language the reader chose for this document, over the one its extension
   * implies. It lives on the tab, because the panel shows one document at a time and
   * the choice belongs to the document: a setting on the editor would be a setting for
   * every file that passes through the panel.
   */
  languageOverride?: string | null;
  onLanguageChange?: (language: string | null) => void;
  /** The indentation the reader chose for this document, over the file's detected shape. */
  indentOverride?: IndentSetting | null;
  onIndentChange?: (indent: IndentSetting | null) => void;
  /**
   * The sentence the header shows where a file shows its folders: a buffer has no path,
   * and a file the browser picked has a name and bytes but no path either. Saying so is
   * the honest version of an empty space, and it is the fact a reader needs before they
   * press Save.
   */
  pathNote?: string;
}

interface FileData {
  content: string;
  language: string;
  size: number;
  nextOffset: number;
  truncated: boolean;
  // The file's first bytes hold a NUL (git's test): no text view, only the download.
  binary?: boolean;
  // The on-disk modification time. Kept for the viewers that compare a watched file
  // by time and size; the editor saves against `version`.
  mtime?: string;
  /** The exact version of the bytes, as the read reported them (lib/file-version-stamp.ts). */
  version?: string;
  /** Whole milliseconds of the modification time, for ordering answers only. */
  mtimeMs?: number;
}

/** How long a revealed line keeps its flash: long enough to catch the eye mid-scroll. */
const REVEAL_FLASH_MS = 1400;
/**
 * How many frames a reveal keeps asking for its row. The panel opens with a
 * measurement pass and a long file lays its rows out over more than one frame, so the
 * frame after the file's read is not always the frame the row is on screen in. Bounded,
 * because a line the view will never render must not ask forever.
 */
const REVEAL_RETRY_FRAMES = 30;
/** The outline's column: the width the reader drags, the floor a drag cannot pass, and the
 *  share of the row it may take.
 *
 *  The **floor is measured**: the width of the header's `Source / Preview / Diff / Edit` strip,
 *  the narrowest row the file's header can be, so the column narrows to exactly the strip and
 *  never to a sliver narrower than it (the ask, 2026-12, twice). A file with one view has no
 *  strip, and `TOC_MIN_WIDTH` is that file's floor.
 *
 *  The **cap is the row's share** — 45% — so an outline can never starve the document it points
 *  at. The two are written to the sheet as `--file-toc-min-width` and `--file-toc-cap`, and the
 *  cap is raised to the floor when a row cannot pay 45% of itself: a static `max-width: 45%`
 *  alone cut the column *narrower* than the strip in a narrow panel, which is the opposite of a
 *  minimum. */
const TOC_DEFAULT_WIDTH = 268;
const TOC_MIN_WIDTH = 160;
const TOC_MAX_WIDTH = 520;
const TOC_MAX_ROW_SHARE = 0.45;
/** The views' glyphs speak (`./FileViewModeIcons`), and these are the words behind them: the
 *  words of the `File Mode` button's list, each row's tooltip, and its accessible name. The
 *  button itself paints only the label `files.fileMode` and the current view's glyph. */
const DISPLAY_MODE_LABEL_KEYS: Record<DisplayMode, string> = {
  source: "i18n.source",
  preview: "i18n.preview",
  diff: "i18n.diff",
  edit: "i18n.edit",
};

/** The glyph a tab draws for its mode. The keys are the modes, so the map is the type. */
const DISPLAY_MODE_GLYPHS: Record<DisplayMode, FileViewModeGlyph> = {
  source: "source",
  preview: "preview",
  diff: "diff",
  edit: "edit",
};

/** The route's reason, in the pack's words. Four refusals, four sentences. */
const DIFF_DENIAL_KEYS: Record<string, string> = {
  "outside-root": "files.diffDenied.outsideRoot",
  "link-escapes-root": "files.diffDenied.linkEscapesRoot",
  "parent-segment": "files.diffDenied.parentSegment",
  "unresolvable": "files.diffDenied.unresolvable",
};

/**
 * How a "Select for Compare" tab ended. `pending` covers the read of the pair, so
 * a comparison is never shown as a plain file while its answer is still coming.
 */
type CompareState =
  | { status: "pending" }
  | { status: "ok" }
  | { status: "identical" }
  | { status: "failed"; code?: CompareFailureCode };

/** The codes `app/api/files/compare` answers a refused comparison with. */
type CompareFailureCode = "DENIED" | "NOT_FOUND" | "TOO_LARGE" | "BINARY" | "DIFF_FAILED";

const COMPARE_FAILURE_KEYS: Record<CompareFailureCode, string> = {
  DENIED: "files.compareDenied",
  NOT_FOUND: "files.compareMissing",
  TOO_LARGE: "files.compareTooLarge",
  BINARY: "files.compareBinary",
  // The pair read and the patch failed: the app's existing "the comparison did not
  // load" sentence, because that is what happened, and inventing a permission
  // story for a git failure is the bug this line refuses.
  DIFF_FAILED: "files.compareLoadFailed",
};

const FILE_CODE_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--fs-body)",
  lineHeight: 1.6,
};

const FILE_LINE_NUMBER_STYLE: CSSProperties = {
  width: 48,
  minWidth: 48,
  padding: "0 10px",
  textAlign: "right",
  color: "var(--text-dim)",
  background: "var(--bg-panel)",
  borderRight: "var(--hairline) solid var(--border)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--fs-micro)",
  fontStyle: "normal",
  fontVariantNumeric: "tabular-nums",
  lineHeight: "20.8px",
  userSelect: "none",
  flexShrink: 0,
  verticalAlign: "top",
};

// The gutter stays put while a wide line scrolls sideways: `position: sticky`
// against the viewer's own scroller. Only the highlighted Source view (at most
// SOURCE_HIGHLIGHT_MAX_LINES rows) pins it; the browser repositions every sticky
// number on each scroll, which a long lightweight file cannot afford.
const FILE_PINNED_LINE_NUMBER_STYLE: CSSProperties = {
  ...FILE_LINE_NUMBER_STYLE,
  position: "sticky",
  left: 0,
  zIndex: 1,
};

type SourceCodeRendererProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0] & {
  wrapLines: boolean;
};

interface SelectedLineRange {
  startLine: number;
  endLine: number;
}

function MentionIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function closestSourceLine(node: Node): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  return element?.closest<HTMLElement>(".file-source-line[data-line-number]") ?? null;
}

function getSelectedSourceLineRange(root: HTMLElement, selection: Selection | null): SelectedLineRange | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  let startElement = closestSourceLine(range.startContainer);
  let endElement = closestSourceLine(range.endContainer);
  if (!startElement || !endElement || !root.contains(startElement) || !root.contains(endElement)) return null;

  let startLine = Number(startElement.dataset.lineNumber);
  let endLine = Number(endElement.dataset.lineNumber);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;

  if (startLine < endLine) {
    // Browser ranges can start at the end of the preceding line or end at the
    // start of the following line. Exclude either boundary line when none of
    // its source text is actually selected.
    const startContent = startElement.querySelector<HTMLElement>(".file-source-line-content");
    if (startContent?.contains(range.startContainer)) {
      const selectedSuffix = document.createRange();
      selectedSuffix.selectNodeContents(startContent);
      selectedSuffix.setStart(range.startContainer, range.startOffset);
      if (selectedSuffix.toString().length === 0) {
        const nextLine = startElement.nextElementSibling;
        if (nextLine instanceof HTMLElement && nextLine.matches(".file-source-line[data-line-number]")) {
          startElement = nextLine;
          startLine = Number(startElement.dataset.lineNumber);
        }
      }
    }

    const endContent = endElement.querySelector<HTMLElement>(".file-source-line-content");
    if (endContent?.contains(range.endContainer)) {
      const selectedPrefix = document.createRange();
      selectedPrefix.selectNodeContents(endContent);
      selectedPrefix.setEnd(range.endContainer, range.endOffset);
      if (selectedPrefix.toString().length === 0) {
        const previousLine = endElement.previousElementSibling;
        if (previousLine instanceof HTMLElement && previousLine.matches(".file-source-line[data-line-number]")) {
          endElement = previousLine;
          endLine = Number(endElement.dataset.lineNumber);
        }
      }
    }
  }

  if (startLine > endLine) return null;
  return { startLine, endLine };
}

function SourceCodeRenderer({ rows, stylesheet, useInlineStyles, wrapLines }: SourceCodeRendererProps) {
  return rows.map((row, lineIndex) => {
    const children = row.children ?? [];
    const firstChildClasses = children[0]?.properties?.className;
    const hasLineNumber = Array.isArray(firstChildClasses)
      && firstChildClasses.includes("react-syntax-highlighter-line-number");
    const lineNumberNode = hasLineNumber ? children[0] : null;
    const contentNodes = hasLineNumber ? children.slice(1) : children;

    return (
      <span
        className="file-source-line"
        data-line-number={lineIndex + 1}
        key={`source-line-${lineIndex}`}
        style={{ display: "flex", minWidth: "100%" }}
      >
        {lineNumberNode && renderSyntaxNode({
          node: lineNumberNode,
          stylesheet,
          useInlineStyles,
          key: `source-line-number-${lineIndex}`,
        })}
        <span
          className="file-source-line-content"
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            overflowWrap: wrapLines ? "anywhere" : "normal",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
          }}
        >
          {contentNodes.map((node, tokenIndex) => renderSyntaxNode({
            node,
            stylesheet,
            useInlineStyles,
            key: `source-token-${lineIndex}-${tokenIndex}`,
          }))}
        </span>
      </span>
    );
  });
}

/**
 * The files API answers a path that is gone with a bare "Not found". A file
 * can be opened from history (a turn's written-files card, an old link) after
 * a later command removed it, so say that instead of echoing the server text.
 */
function describeFileError(error: string, t: ReturnType<typeof useI18n>["t"]): string {
  return error === "Not found" ? t("files.notFound") : error;
}

function getFileApiUrl(
  filePath: string,
  type: "read" | "download" | "meta" | "preview" | "serve" | "watch",
  sourceSessionId?: string | null,
  params: Record<string, string | number | undefined> = {},
): string {
  const encoded = encodeFilePathForApi(filePath);
  const searchParams = new URLSearchParams({ type });
  if (sourceSessionId) searchParams.set("sessionId", sourceSessionId);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) searchParams.set(key, String(value));
  }
  return `/api/files/${encoded}?${searchParams.toString()}`;
}

/**
 * A file's live watch, through the page's one shared stream (lib/file-watch-channel.ts).
 *
 * A browser allows about six open connections to one host over HTTP/1.1. Every open file
 * tab used to take one of them for its own EventSource, on top of the open session, the
 * running-session stream and any terminal, and a refresh's document request queued behind
 * watchers of files nobody was looking at: the service worker answered that starved
 * navigation with a fallback page on a healthy server (e2e/offline-navigation.mjs). The
 * handlers are read through a ref, so a subscription is not rebuilt on every render.
 */
function useFileWatch(
  filePath: string,
  sourceSessionId: string | null | undefined,
  enabled: boolean,
  handlers: {
    onConnected: (info: { changed: boolean }) => void;
    onChange: (info: { mtime?: string; size?: number; mtimeMs?: number; ctimeMs?: number; ino?: number; version?: string; self?: boolean; selfWriteId?: string }) => void;
    onDisconnected: () => void;
  },
) {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!enabled) return;
    return subscribeFileWatch(
      { filePath, sourceSessionId },
      {
        onConnected: (info) => handlersRef.current.onConnected(info),
        onChange: (info) => handlersRef.current.onChange(info),
        // A file that is gone is a change to nothing: the viewer's own read reports it.
        onRemoved: () => handlersRef.current.onChange({ size: 0 }),
        onDisconnect: () => handlersRef.current.onDisconnected(),
      },
    );
  }, [filePath, sourceSessionId, enabled]);
}

function DownloadLink({ filePath, sourceSessionId }: { filePath: string; sourceSessionId?: string | null }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      title={t("i18n.downloadFile")}
      aria-label={t("i18n.downloadFile")}
      className="file-viewer-icon-button"
      onClick={() => {
        void (async () => {
          setBusy(true);
          try {
            const { saveLocalFileAs } = await import("@/lib/desktop-native");
            await saveLocalFileAs(
              filePath,
              getFileName(filePath),
              getFileApiUrl(filePath, "download", sourceSessionId),
            );
          } catch (error) {
            console.error("Failed to save file:", error);
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    </button>
  );
}

function DesktopPathActions({ filePath }: { filePath: string }) {
  const { t } = useI18n();
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    void import("@/lib/desktop-native").then(({ isTauriDesktop }) => {
      setDesktop(isTauriDesktop());
    });
  }, []);
  if (!desktop) return null;

  const openLabel = t("fileViewer.openDefaultApp");
  const revealLabel = t(revealLabelKey(getDesktopPlatform()));
  const run = (action: (nativeApi: typeof import("@/lib/desktop-native")) => Promise<void>) => {
    import("@/lib/desktop-native").then(action).catch((error: unknown) => {
      appNotify.error({
        message: t("fileViewer.actionFailed", { error: errorMessage(error) }),
      });
    });
  };

  return (
    <>
      <button
        type="button"
        title={openLabel}
        aria-label={openLabel}
        className="file-viewer-icon-button"
        onClick={() => run(({ openPathNative }) => openPathNative(filePath))}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          <polyline points="15 3 21 3 21 9" />
          <line x1="10" y1="14" x2="21" y2="3" />
        </svg>
      </button>
      <button
        type="button"
        title={revealLabel}
        aria-label={revealLabel}
        className="file-viewer-icon-button"
        onClick={() => run(({ revealItemInDirNative }) => revealItemInDirNative(filePath))}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </svg>
      </button>
    </>
  );
}

/** The editor's own save: a second after the last keystroke, before a reader
 *  thinks to ask. The window for a save of their own (Cmd+S) stays open. */
const AUTO_SAVE_MS = 1_000;

/**
 * The toolbar's identity: the file's name, then the folders it lives in.
 *
 * The row used to print the path relative to the panel's folder, so a file read from
 * one checkout and the same file read from another wore two names, and a root file
 * showed a bare word with nothing beside it. The absolute path is the file's one name,
 * and the row leads with the part the reader is looking for: the name in the row's own
 * ink, then the folders behind it in the row's mono ink. What does not fit is clipped by
 * the path's own box — the folder tail collapses to an ellipsis first — and the whole
 * path is on the row's tooltip.
 */
function getPathNameAndDir(filePath: string): { name: string; dir: string } {
  // The display separator on every platform: a Windows path arrives with `\`, and the
  // header shows a path a reader reads, not one a shell parses.
  const path = filePath.replace(/\\/g, "/");
  const slash = path.lastIndexOf("/");
  if (slash < 0) return { name: path, dir: "" };
  const name = path.slice(slash + 1);
  // The folder tail carries no trailing slash: it follows the name, and a slash at the
  // end of a line of text is a seam with nothing after it. The name leads, the folders
  // say where it is, and the whole string stays copyable as the path.
  return { name: name || path, dir: path.slice(0, slash) };
}

function FileViewerToolbar({
  filePath,
  metadata,
  watching,
  sourceSessionId,
  children,
}: {
  filePath: string;
  /** Kept by the callers that read a file through a session; the header names the file
   *  by its absolute path, so the row itself no longer needs the folder. */
  cwd?: string;
  metadata?: string | null;
  watching: boolean;
  sourceSessionId?: string | null;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const liveLabel = watching ? t("i18n.liveSync") : t("i18n.notWatching");
  return (
    <div className="file-viewer-toolbar">
      {/* The watcher's dot leads the row, before the file's name: whether the file is
          live on disk is the first thing this header says, and the trailing cluster
          belongs to the view's controls. */}
      <span
        title={liveLabel}
        aria-label={liveLabel}
        className={`file-viewer-live-status${watching ? " is-live" : ""}`}
      >
        {/* The dot, not the word: "Live"/"Static" is the same fact the dot carries, and
            the row's width belongs to the file's name. The label is on the dot, and the
            e2e reads the dot's state by its class. */}
        <span className="file-viewer-live-indicator" />
      </span>
      <div className="file-viewer-identity">
        <span className="file-viewer-file-icon" aria-hidden="true">
          {getFileIcon(getFileName(filePath), 15)}
        </span>
        <span className="file-viewer-path" title={metadata ? `${filePath} · ${metadata}` : filePath}>
          {(() => {
            const parts = getPathNameAndDir(filePath);
            return (
              <>
                <span className="file-viewer-path-name">{parts.name}</span>
                {parts.dir ? <span className="file-viewer-path-dir">{parts.dir}</span> : null}
              </>
            );
          })()}
        </span>
        {/* The caption — `markdown · 81 lines · 3.5 KB` — is out of the row. It spent the
            header's width, where the name is trying to be read, on facts nobody looks
            for while finding the file they have already opened: the language, a line
            count, a byte count. They are on the name's tooltip, for the reader who
            wants them, and the row is the file's name and its controls. */}
      </div>
      <div className="file-viewer-controls">
        {children}
        <DesktopPathActions filePath={filePath} />
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
    </div>
  );
}


/**
 * The name the language row shows: Monaco's label for the id, and the id itself while
 * the registry has not been read (opening the menu is what reads it).
 */
function languageLabelOf(id: string, options: EditorLanguageOption[] | null): string {
  if (!options) return id;
  return options.find((option) => option.id === id)?.label ?? id;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


function ImageViewer({ filePath, cwd, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const syncRequestRef = useRef(0);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setNaturalSize(null);
    setError(null);
    setWatching(false);
  }, [filePath, sourceSessionId]);

  const synchronize = () => {
    const requestId = ++syncRequestRef.current;
    fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
      .then((response) => response.json())
      .then((next: { size?: number; error?: string }) => {
        if (requestId !== syncRequestRef.current) return;
        if (next.error) {
          setError(next.error);
          return;
        }
        if (typeof next.size === "number") setSize(next.size);
        setNaturalSize(null);
        setError(null);
        setBust((value) => value + 1);
      })
      .catch((nextError) => {
        if (requestId === syncRequestRef.current) setError(String(nextError));
      });
  };

  useFileWatch(filePath, sourceSessionId, watchEnabled, {
    onConnected: ({ changed }) => {
      setWatching(true);
      // The watchers exist now. A stream that reconnects is not a file that
      // changed: the viewer re-reads only when the signature the stream reports
      // is not the one this page last saw.
      if (changed) synchronize();
    },
    onChange: (info) => {
      syncRequestRef.current += 1;
      if (typeof info.size === "number") setSize(info.size);
      setNaturalSize(null);
      setError(null);
      setBust((value) => value + 1);
    },
    onDisconnected: () => setWatching(false),
  });

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  const formatSizeStr = size != null ? formatSize(size) : null;
  const metadata = [
    ext || "image",
    naturalSize ? `${naturalSize.w} × ${naturalSize.h}` : null,
    formatSizeStr,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div
        className="file-viewer-image-stage"
      >
        {error ? (
          <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)" }}>{describeFileError(error, t)}</div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError("Failed to load image")}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              boxShadow: "var(--shadow-popover)",
            }}
          />
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioViewer({ filePath, cwd, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  const synchronize = () => {
    fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
      .then((response) => response.json())
      .then((next: { size?: number; error?: string }) => {
        if (next.error) {
          setError(next.error);
          return;
        }
        if (typeof next.size === "number") setSize(next.size);
      })
      .catch((nextError) => setError(String(nextError)));
  };
  // The mount snapshot is a fresh read of the current file, not a dependency of the effect
  // that takes it; the shared stream's `connected` frame calls the same function directly.
  const synchronizeRef = useRef(synchronize);
  synchronizeRef.current = synchronize;

  useEffect(() => {
    if (!watchEnabled) return;
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    setWatching(false);
    // The snapshot the open stream would have taken, for the case where watching is
    // enabled for this file and the stream is already open for it. Read through a ref: the
    // snapshot is a fresh fetch of the current file, not this effect's dependency.
    void synchronizeRef.current();
  }, [filePath, sourceSessionId, watchEnabled]);

  useFileWatch(filePath, sourceSessionId, watchEnabled, {
    onConnected: ({ changed }) => {
      setWatching(true);
      // The watchers exist now. A stream that reconnects is not a file that
      // changed: the viewer re-reads only when the signature the stream reports
      // is not the one this page last saw.
      if (changed) synchronize();
    },
    onChange: (info) => {
      if (typeof info.size === "number") setSize(info.size);
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    },
    onDisconnected: () => setWatching(false),
  });

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);
  const metadata = [
    ext || "audio",
    duration != null ? formatDuration(duration) : null,
    size != null ? formatSize(size) : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div
        className="file-viewer-audio-stage"
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)", marginBottom: 12, textAlign: "center" }}>
              {describeFileError(error, t)}
            </div>
          )}
          <audio
            key={src}
            controls
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load audio")}
            style={{ width: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

/* The video's own strip names the file by its absolute path, like every other file
   header, so this viewer has no use for the panel's folder. */
function VideoViewer({ filePath, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const syncRequestRef = useRef(0);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    setWatching(false);
  }, [filePath, sourceSessionId]);

  const synchronize = () => {
    const requestId = ++syncRequestRef.current;
    fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
      .then((response) => response.json())
      .then((next: { size?: number; error?: string }) => {
        if (requestId !== syncRequestRef.current) return;
        if (next.error) {
          setError(next.error);
          return;
        }
        if (typeof next.size === "number") setSize(next.size);
        setDuration(null);
        setError(null);
        setBust((value) => value + 1);
      })
      .catch((nextError) => {
        if (requestId === syncRequestRef.current) setError(String(nextError));
      });
  };

  useFileWatch(filePath, sourceSessionId, watchEnabled, {
    onConnected: ({ changed }) => {
      setWatching(true);
      // The watchers exist now. A stream that reconnects is not a file that
      // changed: the viewer re-reads only when the signature the stream reports
      // is not the one this page last saw.
      if (changed) synchronize();
    },
    onChange: (info) => {
      syncRequestRef.current += 1;
      if (typeof info.size === "number") setSize(info.size);
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    },
    onDisconnected: () => setWatching(false),
  });

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "4px 16px",
          borderBottom: "var(--hairline) solid var(--border)",
          fontSize: "var(--fs-micro)",
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span
          className="file-viewer-strip-path"
          style={{ fontFamily: "var(--font-mono)" }}
          title={filePath}
        >
          {filePath}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "video"}</span>
        {duration != null && <span>{formatDuration(duration)}</span>}
        {size != null && <span>{formatSize(size)}</span>}
        <span
          title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "var(--success)" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "var(--success)" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px var(--success)" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
          minHeight: 0,
        }}
      >
        <div style={{ width: "min(960px, 100%)", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: 0 }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)", marginBottom: 12, textAlign: "center" }}>
              {describeFileError(error, t)}
            </div>
          )}
          <video
            key={src}
            controls
            playsInline
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load video")}
            style={{ maxWidth: "100%", maxHeight: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

function DocumentViewer({ filePath, cwd, sourceSessionId, initialPage, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ext = getFileExt(filePath);
  const isPdf = ext === "pdf";
  const pageFragment = isPdf && initialPage && initialPage > 0 ? `#page=${initialPage}` : "";
  const previewUrl = isPdf
    ? `${getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined)}${pageFragment}`
    : getFileApiUrl(filePath, "preview", sourceSessionId, bust ? { v: bust } : undefined);

  const synchronize = () => {
    fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
      .then((r) => r.json())
      .then((d: { size?: number; error?: string }) => {
        if (d.error) setError(d.error);
        if (typeof d.size === "number") {
          setSize(d.size);
          if (!isPdf && d.size > DOCX_PREVIEW_MAX_BYTES) {
            setError("DOCX too large for preview (>10MB)");
          }
        }
      })
      .catch((e) => setError(String(e)));
  };

  useEffect(() => {
    if (!watchEnabled) return;
    setBust(0);
    setSize(null);
    setError(null);
    setWatching(false);
    // The snapshot the open stream would have taken on `connected`.
    synchronize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, isPdf, sourceSessionId, watchEnabled]);

  useFileWatch(filePath, sourceSessionId, watchEnabled, {
    onConnected: ({ changed }) => {
      setWatching(true);
      // The watchers exist now. A stream that reconnects is not a file that
      // changed: the viewer re-reads only when the signature the stream reports
      // is not the one this page last saw.
      if (changed) synchronize();
    },
    onChange: (info) => {
      if (typeof info.size === "number") {
        setSize(info.size);
        if (!isPdf && info.size > DOCX_PREVIEW_MAX_BYTES) {
          setError("DOCX too large for preview (>10MB)");
          return;
        }
      }
      setError(null);
      setBust((b) => b + 1);
    },
    onDisconnected: () => setWatching(false),
  });

  const metadata = [
    ext === "docx" ? "DOCX preview" : "PDF",
    size != null ? formatSize(size) : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div className="file-viewer-document-stage">
        {error ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, color: "var(--danger)", fontSize: "var(--fs-body)", textAlign: "center" }}>
            {describeFileError(error, t)}
          </div>
        ) : (
          <iframe
            key={previewUrl}
            src={previewUrl}
            sandbox={isPdf ? undefined : "allow-same-origin"}
            title={t("i18n.previewFile", { file: getFileName(filePath) })}
            style={{ width: "100%", height: "100%", border: "none", background: isPdf ? "var(--bg)" : "#eef1f5" }}
          />
        )}
      </div>
    </div>
  );
}

export function FileViewer({
  filePath,
  cwd,
  sourceSessionId,
  diffSessionId,
  diffCommitSha,
  compareWith,
  onOpenFile,
  onMentionLines,
  onAtMention,
  gitRefreshKey,
  initialDisplayMode,
  initialState,
  initialPage,
  revealLine,
  revealToken,
  onStateChange,
  previewEnabled = true,
  watchEnabled = true,
  onDirtyChange,
  initialDraft,
  onDraftChange,
  untitled = false,
  untitledName,
  onSaveAs,
  onWriteDocument,
  saveLabelKey,
  documentKey,
  languageOverride,
  onLanguageChange,
  indentOverride,
  onIndentChange,
  pathNote,
}: Props) {
  // A temp file has no path, so no extension picks the viewer and no fetch
  // starts: the editor owns the buffer, and Cmd+S is the way onto disk.
  if (untitled) {
    return (
      <TextFileViewer
        filePath={filePath}
        cwd={cwd}
        sourceSessionId={sourceSessionId}
        onAtMention={onAtMention}
        initialDraft={initialDraft}
        onDraftChange={onDraftChange}
        onDirtyChange={onDirtyChange}
        onStateChange={onStateChange}
        previewEnabled={previewEnabled}
        documentKey={documentKey}
        languageOverride={languageOverride}
        onLanguageChange={onLanguageChange}
        indentOverride={indentOverride}
        onIndentChange={onIndentChange}
        pathNote={pathNote}
        untitled
        untitledName={untitledName}
        onSaveAs={onSaveAs}
        onWriteDocument={onWriteDocument}
        saveLabelKey={saveLabelKey}
      />
    );
  }
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isAudioPath(filePath)) {
    return <AudioViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isVideoPath(filePath)) {
    return <VideoViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} initialPage={initialPage} watchEnabled={watchEnabled} />;
  }
  return <TextFileViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} diffSessionId={diffSessionId} diffCommitSha={diffCommitSha} compareWith={compareWith} onOpenFile={onOpenFile} onMentionLines={onMentionLines} onAtMention={onAtMention} gitRefreshKey={gitRefreshKey} initialDisplayMode={initialDisplayMode} initialState={initialState} revealLine={revealLine} revealToken={revealToken} onStateChange={onStateChange} watchEnabled={watchEnabled} onDirtyChange={onDirtyChange} initialDraft={initialDraft} onDraftChange={onDraftChange} documentKey={documentKey} saveLabelKey={saveLabelKey} languageOverride={languageOverride} onLanguageChange={onLanguageChange} indentOverride={indentOverride} onIndentChange={onIndentChange} previewEnabled={previewEnabled} />;
}

function TextFileViewer({
  filePath,
  cwd,
  sourceSessionId,
  diffSessionId,
  diffCommitSha,
  compareWith,
  onOpenFile,
  onMentionLines,
  onAtMention,
  gitRefreshKey,
  initialDisplayMode,
  initialState,
  onStateChange,
  revealLine,
  revealToken,
  previewEnabled = true,
  watchEnabled = true,
  onDirtyChange,
  initialDraft,
  onDraftChange,
  untitled = false,
  untitledName,
  onSaveAs,
  onWriteDocument,
  saveLabelKey,
  documentKey,
  languageOverride,
  onLanguageChange,
  indentOverride,
  onIndentChange,
  pathNote,
}: Props) {
  const { t } = useI18n();
  const [data, setData] = useState<FileData | null>(null);
  /**
   * The counter inside `contentSource`: the editor's name for the bytes it is being
   * shown.
   *
   * The model is the document while the reader types, and the viewer's draft is a
   * report of it, so a render that carries anything else is one of two things: a
   * read's answer (the file moved, the reader reloaded it, the document changed) —
   * apply it; or an older snapshot of the words the reader is typing — keep the model.
   * A string of bytes cannot tell those apart; a read that was asked for and answered
   * can. This counter moves on every accepted read and nowhere else — not on typing,
   * not on a save's settle, not on a clear of the draft — and it is what lets the
   * editor refuse the second and take the first. `lib/editor/document-sync.ts` is the
   * rule that reads it.
   */
  const [contentSourceSeq, setContentSourceSeq] = useState(0);
  const [gitDiff, setGitDiff] = useState<GitFileDiffResponse | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = useState(false);
  const [gitDiffResolved, setGitDiffResolved] = useState(false);
  /**
   * Why git refused this file's diff, in the route's own words (`outside-root`,
   * `link-escapes-root`, `parent-segment`, `unresolvable`). A refused diff used to
   * mean "no diff", and the view slid back to the source: the reader was left with
   * a file, no change, and no sentence about why. The refusal is four different
   * situations, and the panel names the one it is in.
   */
  const [gitDiffDenial, setGitDiffDenial] = useState<string | null>(null);
  /**
   * A "Select for Compare" tab's own answer, and the reason it is kept apart from
   * the git diff above.
   *
   * A comparison ends in one of five ways beyond "here is the patch": the two files
   * are identical, one of them is no longer on disk, one is binary, one is over the
   * size cap, one is outside the folders this app may read. All five used to look
   * the same as "this file has no change": `hasDiff` went false, the Diff mode left
   * the mode switch, the tab demoted itself to the source view — and "Compare with
   * X" opened a plain text editor. That is the bug this state exists to kill: the
   * comparison tab keeps its Diff mode whatever the answer, and the pane says which
   * answer it is.
   */
  const [compareState, setCompareState] = useState<CompareState | null>(
    compareWith ? { status: "pending" } : null,
  );
  const [sessionDiff, setSessionDiff] = useState<SessionFileDiffResponse | null>(null);
  const [sessionDiffLoading, setSessionDiffLoading] = useState(false);
  const [sessionDiffResolved, setSessionDiffResolved] = useState(false);
  // Both records exist for a file that also has uncommitted changes: the session
  // record is the default (it is what the card counted), and this switch offers
  // the working tree. Reset with the file.
  const [preferGitDiff, setPreferGitDiff] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /**
   * The shell this viewer runs in, read once at mount. The question is **computer or
   * phone**: the desktop app, a browser tab on a computer and the installed web app on a
   * computer are one shell with a mouse, and there a file opens in `Edit`; a touch device
   * — a phone's browser, the installed phone app, a paired phone — opens a file to be
   * **read**, so `Preview` where the file has a rendered form and `Source` where it does
   * not. The reader's own picked view and an explicit hint (a diff row, a search result,
   * "Open in editor") win over this, as they always did.
   *
   * State, not a bare call, so a server render (no `window`, no `matchMedia`) and the
   * client's first render answer the same question the same way.
   */
  const [host] = useState<FileViewerHost>(() => resolveFileViewerHost({
    tauriDesktop: isTauriDesktop(),
    coarsePointer: typeof window === "undefined" || !window.matchMedia
      ? undefined
      : window.matchMedia(COARSE_POINTER_QUERY).matches,
  }));
  // The path default is resolved here, before the first fetch, so a markdown or
  // HTML file renders its preview as the first thing painted. Deciding it after
  // the contents load painted the source view for a frame first.
  // A buffer with no path has no source or diff to read, and opens in the editor —
  // a document being written — but the resolver's rule still stands over it: the
  // reader's own picked view is theirs, so a Preview picked on this buffer is what
  // it opens in until they choose again. The tab names `edit` as the opening view,
  // so the answer with no record is `edit`, exactly as before.
  const requestedInitialDisplayMode: DisplayMode =
    resolveInitialFileDisplayMode(initialState, initialDisplayMode, filePath, host);
  /**
   * Whether the view this viewer opens in is a **choice**, not the shell's default. The
   * reader's own pick (the record's `displayModePicked`) and a caller that named the view
   * it opened the file in (a diff row, a search jump, "New file", "Open in editor") are
   * choices; a record whose mode came from the shell's default is not, and must not keep
   * the default from answering again — that is how a file a reader opened last month stays
   * in a view nobody picked after the app's default moved.
   */
  const initialDisplayModePicked =
    initialState?.displayModePicked === true || initialDisplayMode !== undefined;
  // Prose (Markdown, plain text) wraps by default; code keeps its columns. A saved choice wins.
  // A temp file has no path to read a kind from, and it is a prose buffer (it opens in
  // Markdown — `UNTITLED_DEFAULT_LANGUAGE`), so it joins the prose side: its long line is
  // the same sentence going on, and sideways scroll only hides its end.
  const initialWrapLines = resolveInitialWrapLines(initialState, filePath, untitled);
  const initialScrollTop = initialState?.scrollTop ?? 0;
  const initialScrollLeft = initialState?.scrollLeft ?? 0;
  // The outline's column is the reader's switch as much as word wrap is: the tab's
  // record carries it, so switching to another tab and back — and a reload — reopen
  // the contents the reader left open. No record, no column: it starts closed.
  const initialTocOpen = initialState?.tocOpen === true;
  const [displayMode, setDisplayMode] = useState<DisplayMode>(requestedInitialDisplayMode);
  const [wrapLines, setWrapLines] = useState(initialWrapLines);
  const [tocOpen, setTocOpen] = useState(initialTocOpen);
  const [watching, setWatching] = useState(false);
  // HTML preview: the file is served from the app origin so its relative CSS,
  // images and fonts load, which is only safe with scripts off (sandbox without
  // allow-scripts, plus the route's CSP). Pages that need JS can opt into an
  // isolated srcDoc sandbox instead, where scripts run but local files don't load.
  const [htmlScriptsEnabled, setHtmlScriptsEnabled] = useState(false);
  const [htmlPreviewRevision, setHtmlPreviewRevision] = useState(0);
  // Editing. `draft` is the buffer, `baseMtimeRef` the disk time it was read at,
  // and `saveState` what the toolbar says about it. `externalChange` is the
  // watcher reporting a write the editor did not make: with unsaved edits the
  // buffer wins, and the bar offers the reload.
  const [draft, setDraft] = useState<string | null>(initialDraft ?? null);
  const [saveState, setSaveState] = useState<"clean" | "dirty" | "saving" | "saved" | "conflict" | "error">("clean");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  /**
   * Why the file's GitHub blame page did not open, in the app's own words. The press
   * happens inside Monaco's menu, far from any notice row, and a page that did not open
   * has to be explained where the reader is looking: the editor's status row.
   */
  const [blameNotice, setBlameNotice] = useState<string | null>(null);
  /**
   * The file's blame page on GitHub, opened in the browser — the editor's right-click
   * "Git Blame", and the same page the file list's row opens.
   *
   * The viewer hands the server the **absolute** path it opened, because the folder it
   * was handed (`cwd`) is the panel's folder, not necessarily the repository's root: a
   * subfolder of a checkout, a linked worktree of one. The server resolves the path
   * inside the repository and builds the page from the remote and the ref the remote
   * knows this work under (`lib/git/github-url.ts`), so the page is the file's own, on
   * the branch the reader is standing on.
   */
  const handleGitBlame = useCallback(() => {
    if (!cwd) {
      setBlameNotice(t("files.gitBlameNoFolder"));
      return;
    }
    void openGitHubBlamePage({ cwd }, filePath, t("files.gitBlameNoGithub"))
      .then(() => setBlameNotice(null))
      .catch((error: unknown) => setBlameNotice(errorMessage(error)));
  }, [cwd, filePath, t]);
  const [externalChange, setExternalChange] = useState(false);
  // A watcher event is attributable to this editor only when its write ID matches
  // the exact request currently in flight. The generation prevents an older save
  // response from clearing a newer external-change notification.
  const externalChangeRevisionRef = useRef(0);
  const activeWriteRef = useRef<{ id: string; externalChangeRevision: number } | null>(null);
  /**
   * A read of a document that is **already on screen** and failed, in the viewer's
   * own words.
   *
   * The document's `error` state is for a document that never arrived: nothing is on
   * screen, so the viewer's tree is replaced by the card that says so. That tree owns
   * the Monaco surface — its textarea, its caret, its undo stack — so the card cannot
   * stand in for a failure of a read of a document the reader is typing in: every key
   * pressed while the card is up is typed into the page and is gone from the document,
   * and auto save then writes the file without it. Auto save's confirmation read after
   * a clean save is exactly that read, and its failure is exactly that failure, which
   * is why the "typing quickly loses characters, only with auto save on" report was
   * never in the keyboard path at all. A failure with bytes on screen is news in the
   * row; the card is only ever the first paint.
   */
  const [readFailure, setReadFailure] = useState<string | null>(null);
  /**
   * Whether this document's bytes are on screen, read by the read's answer.
   *
   * The answer arrives long after the render that asked for it, and `fetchContent` is
   * built once per document, so the decision "is this news about a document on screen,
   * or about one not yet opened" is read from a ref — never from the closure, which
   * holds the render where the document had no bytes at all.
   */
  const hasBytesRef = useRef(false);
  /** The document on screen, mirrored for the write path: a save decides without a render. */
  const dataRef = useRef<FileData | null>(null);
  /**
   * Where the buffer's base prefix ends on disk, in bytes.
   *
   * A large file arrives in 256 KB chunks with "Load more", so the editor holds the
   * loaded prefix plus the reader's edits — not the file. A write of that buffer as
   * the whole file is a truncation of every byte past the prefix. This says which
   * bytes the buffer covers, so a save splices the disk's tail past it (`fetchDiskTail`
   * in `writeBuffer`). It advances only while no draft is open — a Load more landing
   * mid-draft grows the document, not the buffer's base — and it stays where it is
   * after a spliced save, so every later save of a partial document carries the whole
   * file too.
   */
  const coverageRef = useRef<{ offset: number; size: number; partial: boolean } | null>(null);
  /**
   * Settings › Editor › Auto save, for the one fact this component renders from it:
   * the row's Save button.
   *
   * The machine asks the pref at every decision and needs no subscription. The
   * button is a render, and the reason it was taken away is the switch's own — "the
   * editor saves a second after the typing stops, so there is no Save button to
   * press" — so when that is switched off for a file with a path, the row has no
   * saver left and the tab's unsaved dot has no door. The row speaks when the
   * machine is quiet.
   */
  const [autoSaveOn, setAutoSaveOn] = useState(() => readEditorAutoSave());
  useEffect(() => subscribeEditorAutoSave(() => setAutoSaveOn(readEditorAutoSave())), []);
  const draftRef = useRef<string | null>(null);
  /** The auto-save machine for this document identity (see `lib/editor/auto-save.ts`).
   * It owns the base: the version of the bytes the disk holds, and the number handed
   * to every write, so no closure can send a request against a version it read an hour
   * of renders ago. */
  const autoSaveRef = useRef<AutoSaveDocument | null>(null);
  /** Read by the machine's gates without re-creating the machine. */
  const untitledRef = useRef(untitled);
  const displayModeRef = useRef<DisplayMode>(requestedInitialDisplayMode);
  /**
   * This file's own fallback view, read by the mode's writer through a ref: the writer is a
   * hook above the flags the fallback is derived from, and a writer that took the fallback in
   * its dependency list would be re-created by every read and re-fire every effect that uses it.
   */
  const fallbackDisplayModeRef = useRef<DisplayMode>(requestedInitialDisplayMode);
  /**
   * The Diff pane's verdict: its right column **is this file**, and the reader can
   * type in it. Read by the save machine's gate and by the Cmd/S+S gesture exactly as
   * `displayModeRef` is — both are asked of a machine and a listener that outlive the
   * render which decided them.
   */
  const editableDiffRef = useRef(false);
  /**
   * The Diff pane's undo and redo, handed up by the widget. The window's key gesture is the
   * door that answers `Cmd/Ctrl+Z` there — Monaco's own chord cannot reach a diff editor's
   * sub-editors in a standalone page (see `UNDO_COMMAND_ID` in `MonacoDiffView.tsx`) — so it
   * needs the pane's gesture, not Monaco's command id.
   */
  const diffUndoRedoRef = useRef<{ undo: () => void; redo: () => void } | null>(null);
  untitledRef.current = untitled;
  /**
   * The shell's writer, and the path, read through refs, exactly as the gates read
   * `untitled`.
   *
   * The machine outlives the render that built it: a gate closed over a render's prop
   * both saves a document whose handle was dropped and refuses one whose handle
   * arrived. The path is read the same way for the same reason — a Save As that lands
   * is a tab that gains a path underneath the running save — and what the buffer
   * deserves when the answer arrives (clear it, the disk holds it now / keep it, the
   * buffer **is** the document) depends on the path the tab has then, not on the one
   * it had when the keystroke did.
   */
  const shellWriterRef = useRef(onWriteDocument);
  shellWriterRef.current = onWriteDocument;
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const tRef = useRef(t);
  tRef.current = t;
  const editorRef = useRef<CodeEditorHandle | null>(null);
  const contentRequestRef = useRef(0);
  const gitDiffRequestRef = useRef(0);
  const sessionDiffRequestRef = useRef(0);
  // The in-flight comparison, so leaving the pair cancels it. The counter decides
  // which answer is allowed to paint; this is the half that stops paying for an
  // answer nobody will read — a pair is two file reads and a `git diff --no-index`,
  // up to 2 MB per side.
  const compareAbortRef = useRef<AbortController | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoDiffAppliedRef = useRef(false);
  const scrollRestorePendingRef = useRef(true);
  const viewerStateRef = useRef<FileViewerState>({
    displayMode: requestedInitialDisplayMode,
    displayModePicked: initialDisplayModePicked,
    wrapLines: initialWrapLines,
    scrollTop: initialScrollTop,
    scrollLeft: initialScrollLeft,
    tocOpen: initialTocOpen,
  });
  const onStateChangeRef = useRef(onStateChange);
  // The shell hands the dirty report as a fresh arrow on every render, so the report
  // goes through a ref and the effect answers only to `dirty` itself. With the
  // callback in the dependency list, every shell render re-fired the report, and a
  // report the shell answered with a new tab array is a render loop.
  const onDirtyChangeRef = useRef(onDirtyChange);
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null);

  onStateChangeRef.current = onStateChange;
  onDirtyChangeRef.current = onDirtyChange;

  /**
   * Hand the viewer's switches to the shell, as the reader moves them.
   *
   * The shell's tab record is what a reload reads, and a reload never runs the
   * unmount cleanup — reporting only from there meant the word wrap the reader had
   * just turned on, the view they had switched to, and the place they had scrolled
   * to were all gone on reload, and the editor came back with the wrap off. A
   * deliberate switch reports at once; a scroll reports on the pause, so the panel's
   * record is written on the reader's rhythm and not per pixel.
   */
  const stateReportTimerRef = useRef<number | null>(null);
  const reportViewerState = useCallback((debounceMs = 0) => {
    const send = () => onStateChangeRef.current?.({ ...viewerStateRef.current });
    if (stateReportTimerRef.current !== null) {
      window.clearTimeout(stateReportTimerRef.current);
      stateReportTimerRef.current = null;
    }
    if (debounceMs <= 0) {
      send();
      return;
    }
    stateReportTimerRef.current = window.setTimeout(() => {
      stateReportTimerRef.current = null;
      send();
    }, debounceMs);
  }, []);

  /**
   * Move to another view. `picked` says **who asked**: a row of the header's File Mode
   * menu passes true, because that is the reader's choice and it is the only thing that
   * may outrank the shell's default on the next open. The effects that move the view for a
   * reason of their own (a preview with no rendered form yet, a diff that resolved to no
   * change, a line jump) ask for nothing, so the tab's record keeps saying the reader
   * never chose.
   */
  const updateDisplayMode = useCallback((nextDisplayMode: DisplayMode, options?: { picked?: boolean }) => {
    // The gate, at the one writer of the mode: a view the app has switched off never
    // becomes the tab's view, whoever asked — a menu row, a demote, a line jump, a caller's
    // open hint, a record restored from the panel's storage. The file's own fallback answers,
    // and it is asked of the same gate, so a writer can never land a tab in a view the app
    // does not show.
    const next = enabledFileDisplayMode(nextDisplayMode, fallbackDisplayModeRef.current);
    viewerStateRef.current.displayMode = next;
    if (options?.picked) viewerStateRef.current.displayModePicked = true;
    displayModeRef.current = next;
    setDisplayMode(next);
    reportViewerState();
  }, [reportViewerState]);

  const dirty = draft !== null;
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  useEffect(() => {
    hasBytesRef.current = data !== null;
    dataRef.current = data;
  }, [data]);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  const setDraftAndDirty = useCallback((value: string | null) => {
    setDraft(value);
    draftRef.current = value;
    setSaveState(value === null ? "clean" : "dirty");
    if (value === null) setSaveMessage(null);
    onDraftChange?.(value);
    autoSaveRef.current?.setContent(value);
  }, [onDraftChange]);
  /**
   * `setDraftAndDirty`, reached through a ref, so it is not a dependency of the
   * machine.
   *
   * The caller's `onDraftChange` is an inline arrow in every caller (AppShell passes
   * one per tab), so this callback's identity moves on most renders — and a machine
   * that names it in its deps is rebuilt on most renders. Rebuilt, its own state is
   * gone: the buffer it is protecting, the revision count, the in-flight write, the
   * version of the disk. Today that is invisible, because a recreation flushes the
   * buffer on its way out (auto save is always on, so the words reach the disk and the
   * reader never sees the machine die); with Settings' auto save off the flush is not
   * asked for, and a Save press on the fresh machine answers *nothing* — the silent
   * failure this file's rules exist to prevent. Measured in
   * `e2e/file-save-lifecycle.mjs`, which is what put it here.
   */
  const setDraftAndDirtyRef = useRef(setDraftAndDirty);
  setDraftAndDirtyRef.current = setDraftAndDirty;
  /**
   * The disk's version, mirrored out of the machine.
   *
   * The machine owns the version, and a machine born in the middle of a document's
   * life starts without one: a write with no base is a write that cannot be checked
   * against the disk. The mirror is what lets a fresh machine be seeded with the
   * document's facts — its buffer and the version its predecessor last knew.
   */
  const baseMirrorRef = useRef<AutoSaveBase | null>(null);

  /**
   * The version the disk holds, given to the machine.
   *
   * `authoritative` is the answer that cannot be stale — the write's own response, the
   * first read of a document, a watcher-confirmed read of a file with nothing of ours
   * in the buffer. A confirmation read after a save is not: it was in the air when the
   * next save landed, and writing its older version into the base is what made the
   * following save a conflict with the app's own write.
   */
  const applyBase = useCallback((stamp: AutoSaveBaseInput | null, opts: { authoritative?: boolean } = {}) => {
    autoSaveRef.current?.setBase(baseFromStamp(stamp), opts);
    // Read the answer back, not the offer: the machine refuses an answer older than
    // the disk it already knows, and mirroring the offer would seed a fresh machine
    // with a version that is the disk's past.
    const kept = autoSaveRef.current?.base();
    if (kept !== undefined) baseMirrorRef.current = kept;
  }, []);

  /**
   * Everything on disk from `fromOffset` to the end, in the same 256 KB chunks the
   * viewer loads. The bytes past a loaded prefix are exactly what a save has to carry
   * alongside the buffer; when any chunk cannot be read the answer is null and the
   * save is refused, never guessed.
   */
  const fetchDiskTail = useCallback(async (
    targetPath: string,
    fromOffset: number,
  ): Promise<{ text: string; size: number } | null> => {
    if (!targetPath) return null;
    let offset = fromOffset;
    let text = "";
    let size = 0;
    for (;;) {
      let d: FileData & { error?: string };
      try {
        const response = await fetch(getFileApiUrl(targetPath, "read", sourceSessionId, { offset: offset || undefined }));
        d = (await response.json()) as FileData & { error?: string };
      } catch {
        return null;
      }
      if (d.error || typeof d.content !== "string") return null;
      size = d.size ?? size;
      text += d.content;
      if (d.truncated !== true) return { text, size };
      // A chunk that does not move the offset would loop forever: refuse instead.
      if (typeof d.nextOffset !== "number" || d.nextOffset <= offset) return null;
      offset = d.nextOffset;
    }
  }, [sourceSessionId]);

  /**
   * The write itself: the same PUT, the same refusals, and the base the machine hands
   * over. The route answers `CONFLICT` when the disk no longer holds that version, and
   * the machine below turns that into the bar's Reload / Overwrite row rather than a
   * write over somebody else's work. `baseMtime` goes along for a server that has not
   * learned the version rule; the version is the rule that decides.
   */
  const writeBuffer = useCallback(async (
    buffer: string,
    base: AutoSaveBase | null,
    overwrite: boolean,
  ): Promise<AutoSaveWriteResult> => {
    // A chunk-loaded file's buffer is the loaded prefix plus the reader's edits, not
    // the file: writing it as the whole file is a truncation of every byte past the
    // prefix — the first 256 KB saved over a 776 KB file. The write carries the whole
    // document instead: the buffer plus everything on disk past the prefix it was
    // typed against. When the rest cannot be read, the write is refused — a partial
    // save that reports success is the lie this machine exists to prevent.
    const coverage = coverageRef.current;
    let content = buffer;
    if (coverage?.partial) {
      const tail = await fetchDiskTail(filePathRef.current ?? "", coverage.offset);
      if (!tail) {
        return { ok: false, message: tRef.current("files.savePartialRefused") };
      }
      content = buffer + tail.text;
    } else if (!coverage && dataRef.current?.truncated) {
      // The prefix's end on disk is unknown (no read has applied yet): refuse rather
      // than guess and cut the file.
      return { ok: false, message: tRef.current("files.savePartialRefused") };
    }
    const writeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    activeWriteRef.current = {
      id: writeId,
      externalChangeRevision: externalChangeRevisionRef.current,
    };
    const response = await fetch(getFileApiUrl(filePath, "read", sourceSessionId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        baseVersion: base?.version ?? undefined,
        baseMtime: base && base.mtimeMs > 0 ? new Date(base.mtimeMs).toISOString() : null,
        allowOverwrite: overwrite,
        writeId,
      }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      mtime?: string; version?: string; mtimeMs?: number; size?: number; error?: string; code?: string;
    };
    if (!response.ok) {
      return { ok: false, code: payload.code ?? String(response.status), message: payload.error ?? `HTTP ${response.status}` };
    }
    return { ok: true, base: baseFromStamp(payload) ?? base };
  }, [filePath, sourceSessionId, fetchDiskTail]);

  /**
   * The write of a document the server cannot reach: the shell's act, in the shape
   * the machine judges.
   *
   * A browser-picked file lives at a handle the shell holds, so the viewer asks for
   * the write and reports the answer. There is no version to send (the browser's
   * write is a replace, and the page is the only writer it knows), so the base stays
   * empty and the machine's conflict rule simply never applies to this document —
   * which is the truth of it, because the reader's own buffer is the newest word on
   * that file. The machine treats a write that answers with no stamp as "the disk now
   * holds what went out", which is exactly what the handle did.
   */
  const writeThroughShell = useCallback(async (buffer: string): Promise<AutoSaveWriteResult> => {
    const writeDocument = shellWriterRef.current;
    if (!writeDocument) {
      // The handle is gone (a reload, a revoked grant) between the gate and the write.
      // Say which document this is, and refuse: a save that reported success for bytes
      // nobody wrote is the lie this machine exists to prevent.
      return { ok: false, message: tRef.current("files.editorNoSaveTarget") };
    }
    const result = await writeDocument(buffer);
    return { ok: result.ok, base: null, message: result.message ?? undefined };
  }, []);

  const toggleWrapLines = useCallback(() => {
    // The ref is the state's mirror (the reset effect writes it, the toggle writes it),
    // so the next value is read from it: a side effect must not sit inside a state
    // updater, which React is free to run more than once.
    const next = !viewerStateRef.current.wrapLines;
    viewerStateRef.current.wrapLines = next;
    setWrapLines(next);
    reportViewerState();
  }, [reportViewerState]);

  // The list at the end of this effect answers to **which document this viewer is showing** and
  // the shell's default for it, and to nothing the viewer reports itself.
  //
  // Every value the list used to carry is written back into the tab's record by this component's
  // own state report: the header's view menu (`updateDisplayMode`), the wrap and outline switches,
  // the scroll handler, and this effect's own cleanup. Reading the reported values as dependencies
  // makes a report re-run the report — the shell writes the record, the record moves the values
  // the effect answers to, the effect re-runs, its cleanup answers the live values again, the
  // shell writes the record again — React's "Maximum update depth exceeded" at one cycle per
  // frame, with the setState named at `handleFileViewerStateChange` and the effect named at this
  // effect's cleanup (the console report this component was filed with, on `npm run runtime:prod`).
  //
  // Nothing is lost by answering only to the document. Every shell-driven change of the view
  // record — a mode hint, a diff source, a source change, a page — bumps `viewerRevision`, and the
  // shell keys this viewer by `${tab.id}:${viewerRevision}` (components/AppShell.tsx:3933), so the
  // tab remounts and the mount path above re-applies the record. A report is not a new document,
  // and a report must never move the reader's scroll, outline or view out from under them, which
  // is what a re-run of this effect does. A per-tab key also means an in-place re-init here could
  // carry the previous tab's scroll, wrap and outline into the file the reader just opened.
  useEffect(() => {
    const nextState: FileViewerState = {
      displayMode: requestedInitialDisplayMode,
      displayModePicked: initialDisplayModePicked,
      wrapLines: initialWrapLines,
      scrollTop: initialScrollTop,
      scrollLeft: initialScrollLeft,
      tocOpen: initialTocOpen,
    };

    viewerStateRef.current = nextState;
    scrollRestorePendingRef.current = true;
    autoDiffAppliedRef.current = false;
    displayModeRef.current = requestedInitialDisplayMode;
    setDisplayMode(requestedInitialDisplayMode);
    setWrapLines(initialWrapLines);
    setTocOpen(initialTocOpen);

    return () => {
      if (stateReportTimerRef.current !== null) {
        window.clearTimeout(stateReportTimerRef.current);
        stateReportTimerRef.current = null;
      }
      onStateChangeRef.current?.({ ...viewerStateRef.current });
    };
  }, [filePath, sourceSessionId, untitled, initialDisplayMode]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Read the file.
   *
   * `reason` says **what this read is**, and everything else follows from it
   * (`lib/editor/document-sync.ts` is the rule):
   *
   * - A deliberate read of the document (`open`, `reload`, `watcher`, `page`) is the disk's
   *   word: its bytes go on screen and its stamp moves the save base, in both directions —
   *   a `git checkout` that took the file backwards is the disk, and refusing it left the
   *   editor showing bytes the disk no longer held.
   * - The read a **completed save** asks for is not a request for the disk: the app wrote
   *   that disk a second ago. Its stamp moves the base only when the write's answer left
   *   the machine nothing (`diskIsUnversioned`); it is dropped whole when the disk has
   *   already moved past it (that is the false "changed on disk" this path exists to kill);
   *   and it never writes the editor's bytes while the reader is typing.
   *
   * A failure of any of them is news about the read, not about the document: with bytes on
   * screen it is said in the header's row, never by the card that takes the editor away.
   */
  const fetchContent = useCallback((targetPath: string, options: {
    offset?: number;
    reason?: ReadReason;
    /** The write's answer carried no version, so this read is the only word on the disk. */
    diskIsUnversioned?: boolean;
  } = {}) => {
    const offset = options.offset ?? 0;
    const reason: ReadReason = options.reason ?? "open";
    const diskIsUnversioned = options.diskIsUnversioned === true;
    /** Whether this read may move the machine's base: the disk's word may, a save's own
     *  confirmation may not, and an unversioned disk makes the confirmation the only word. */
    const baseIsAuthoritative = reason !== "save-confirmation" || diskIsUnversioned;
    const requestId = ++contentRequestRef.current;
    /** A read that failed, said where the reader can see it and act on it. */
    const fail = (message: string) => {
      if (hasBytesRef.current) setReadFailure(message);
      else setError(message);
    };
    // The half of "opening a file" that is the app's own read: the bytes, not the
    // editor. `editor.monaco.load` and `editor.create` in `CodeEditor.tsx` are the
    // other halves, and `__piPerf.summary()` puts the three side by side.
    const done = perf.start("file.open.content", { streamed: offset > 0 });
    return fetch(getFileApiUrl(targetPath, "read", sourceSessionId, { offset: offset || undefined }))
      .then((r) => r.json())
      .then((d: FileData & { error?: string }) => {
        done({ bytes: d.size ?? d.content?.length ?? 0, ok: !d.error });
        if (requestId !== contentRequestRef.current) return null;
        if (d.error) {
          fail(d.error);
          return null;
        }
        const stamp = baseFromStamp({ version: d.version, mtime: d.mtime, mtimeMs: d.mtimeMs });
        const outcome = readOutcomeOf({
          reason,
          diskIsUnversioned,
          bufferIsTheReader: draftRef.current !== null,
          stamp,
          base: autoSaveRef.current?.base() ?? null,
        });
        if (outcome === "drop") {
          // Older than the bytes on screen: the answer of a read the disk left behind.
          // Only a read that is not the disk's word is dropped — a reload, a watcher's
          // change, and the first read of a file are taken as they arrive, even when the
          // file went **backwards** (a `git checkout` of an older commit, a restore from
          // a backup). Dropping those left the editor showing bytes the disk no longer
          // held, which is the same bug wearing the opposite sign.
          //
          // The row's sentence about a read that failed goes with it: the read answered.
          setReadFailure(null);
          return null;
        }
        if (outcome === "base") {
          /**
           * The confirmation read of a file whose buffer has moved past the bytes it now
           * holds — the read that lands **in the middle of typing**. Its stamp is the
           * save machine's business and goes to it (the machine keeps the newest version
           * it knows and refuses a base older than that); its **bytes** are not news for
           * the buffer at all. Taking them is what put an older snapshot of the document
           * in front of the editor wearing a fresh `contentSource` name, and cost a
           * whole-document `getValue()`, a viewer re-render and a rule the editor has to
           * refuse every time. `lib/editor/document-sync.ts` is the decision.
           *
           * A deliberate read of the document (an open, a Reload, a watcher's change) is
           * never gated here: the watcher's own rule already refuses to re-read a buffer
           * with the reader's words in it, and a Reload is the reader asking for the disk.
           */
          setReadFailure(null);
          applyBase(stamp, { authoritative: baseIsAuthoritative });
          return d;
        }
        setError(null);
        setReadFailure(null);
        hasBytesRef.current = true;
        setData((current) => offset && current
          ? { ...d, content: current.content + d.content }
          : d);
        // The buffer's base is the loaded prefix: remember where it ends on disk so a
        // save carries the rest of the file instead of only what is on screen. A draft
        // open over the prefix keeps the coverage it was typed against — a Load more
        // landing mid-draft grows the document, not the buffer's base.
        if (draftRef.current === null) {
          coverageRef.current = { offset: d.nextOffset, size: d.size ?? 0, partial: d.truncated === true };
        }
        // The bytes on screen are now the ones this read reported. The stamp in
        // `contentSource` carries most of that news; this counter is the part a stamp
        // cannot be: a deliberate read of bytes that have not moved (a Reload of a file
        // nobody touched), and a continuation read that answers with the stamp of the
        // page it extends.
        setContentSourceSeq((source) => source + 1);
        applyBase(stamp, { authoritative: baseIsAuthoritative });
        setExternalChange((current) => (draftRef.current === null ? false : current));
        return d;
      })
      .catch((e) => {
        done({ ok: false });
        if (requestId !== contentRequestRef.current) return null;
        // The transport failing (a dev server that restarted, a connection pool the
        // page's long-lived streams already hold, an aborted request) says the same
        // thing the route's own error says: this read did not answer.
        fail(String(e));
        return null;
      });
  }, [sourceSessionId, applyBase]);

  /**
   * The auto-save machine, one per document identity.
   *
   * It owns the quiet period, the one-write-per-file rule, and the answers it
   * refuses to act on. The race it exists for: a save of `a` is in flight, the
   * reader types `ab`, and the response for `a` used to clear the draft — which
   * is how a keystroke typed during a save disappeared. Now a response names the
   * buffer revision it wrote: the disk holding `a` never makes the buffer `a`.
   */
  /**
   * `refreshDiff`, reached through a ref, so the save machine is not asked to name it.
   *
   * The machine's deps are `[filePath, writeBuffer, writeThroughShell, fetchContent]` on
   * purpose: a machine rebuilt on a render has lost the buffer it protects, the revision
   * count, the write in flight and the disk's version. `refreshDiff`'s identity moves with
   * the tab's diff coordinates, so the settled write reaches it the way it reaches the
   * other two — through a ref, assigned during render.
   */
  const refreshDiffRef = useRef<() => void>(() => {});

  const autoSave = useMemo(() => createAutoSave({
    delayMs: AUTO_SAVE_MS,
    // The gates the toolbar's own save loop had, in the machine's words. A buffer with
    // no path is auto-saved **only** where the shell can write it where it lies (the
    // browser's picked file and its live handle): naming a scratch buffer's file is a
    // decision, not a side effect of typing. A buffer is saved by itself only while the
    // editor owns it. They read the refs, not the render's values: the machine outlives
    // the render that made it, and a gate closed over a stale prop saves a document
    // whose target is gone.
    enabled: () => {
      if (untitledRef.current && !shellWriterRef.current) return false;
      // The editor owns the buffer in `Edit`, and in `Diff` whenever the pane's right
      // column is the file: there the reader types into the very change they opened the
      // diff to read, and the same machine writes it, with the same version rule and
      // the same refusals. Every other view is a reading view, where a buffer change
      // can only be words typed somewhere else and not on screen.
      if (displayModeRef.current === "edit") return true;
      if (displayModeRef.current === "diff") return editableDiffRef.current;
      return false;
    },
    // Settings › Editor › Auto save. Read per decision, so a flip takes the next
    // keystroke: off means the machine never writes by itself — the timer, the
    // follow-up a write leaves behind, and the closing tab's flush all ask it —
    // while the header's Save, Cmd+S and the conflict row's Overwrite keep working,
    // because a press is a request and is gated by `enabled`, not by this.
    autoEnabled: () => readEditorAutoSave(),
    write: (buffer, base, opts) => (shellWriterRef.current
      ? writeThroughShell(buffer)
      : writeBuffer(buffer, base, opts.overwrite)),
    // The file, not the tab: the same path open in two viewers (a split group keeps
    // both live) shares one write slot, and each landed write's stamp moves the
    // sibling machine's base instead of manufacturing a CONFLICT against it. A
    // shell-written buffer has no server-resolved path to share, and stays per-machine.
    pathKey: () => (shellWriterRef.current ? null : filePathRef.current),
    onSettled: (content, settledBase) => {
      // The disk holds exactly what the buffer held, and the buffer has not moved
      // since. Say so *before* the draft is cleared: clearing first left one
      // render in which the editor's value was the older read-view text while the
      // model carried the typed words, and the value sync replaced the model — a
      // full-model flush, which drops the undo history (Cmd+Z did nothing after a
      // save). One state pass keeps the buffer, the base and the chip agreeing. The
      // machine moved the base to the version its own write produced, so the base needs
      // no word here.
      setData((current) => (current
        ? { ...current, content }
        : current));
      setDraftAndDirtyRef.current(null);
      const completedWrite = activeWriteRef.current;
      if (completedWrite?.externalChangeRevision === externalChangeRevisionRef.current) {
        setExternalChange(false);
      }
      activeWriteRef.current = null;
      // The write's answer is the disk's newest word, and the machine has moved its
      // base to it. Mirrored here so a machine created later carries it.
      if (settledBase) baseMirrorRef.current = settledBase;
      // The read is the disk's answer: a formatter that rewrote the file on save
      // shows up in the buffer as it does in the read view. Safe to re-read: this
      // branch means the buffer is clean, so the read can only confirm it — and it is
      // a NON-authoritative confirmation: the next save may already have moved the disk
      // past the moment this read stats it, and `fetchContent` refuses an answer older
      // than the base the machine holds. That refusal is the false-conflict fix.
      //
      // One exception. A write whose answer carried **no version** left the base at the
      // version the request went out with, which is now the disk's past; the next save
      // would meet a server that says "changed on disk" about nothing but our own write.
      // Such a server (an older build, a proxy that answered the route) cannot re-base
      // the machine, so this read is the only word there is, and it is taken.
      //
      // And one case with no read at all: a document with no path. The browser's picked
      // file was written through its handle, the bytes the write put there *are* the
      // document, and a read of the empty path answers with an error and paints it over
      // the words the reader just saved.
      if (filePath) {
        void fetchContent(filePath, {
          reason: "save-confirmation",
          diskIsUnversioned: !settledBase?.version,
        });
        // The write is what moved the working tree, and the working tree is what answers
        // whether this file has a diff at all. The watcher's frame for this very write is
        // swallowed as our own echo, so nothing else asks: without this, a file edited and
        // saved in the panel kept answering "no changes", and the header's File Mode list
        // kept no `Diff` row over bytes git calls modified.
        refreshDiffRef.current();
      }
    },
    onStaleSave: () => {
      // The disk has the text that was written; the buffer is newer. The machine
      // re-based the next write from its own answer, the buffer stays, the unsaved
      // mark stays, and the file is not re-read: the read of a file the machine is
      // about to overwrite is the stale answer that used to arrive with this save.
      //
      // A write that succeeded is proof the disk had no outside change after the
      // version this save went out against — an outside change would have been a
      // conflict, not a write. So the watcher frame for this very write (which can
      // arrive before the answer and raise the bar's "changed on disk" offer) is
      // answered here as well as in `onSettled`: the frame is the app's own save,
      // and the row must not keep offering a reload for it while the reader types on.
      const completedWrite = activeWriteRef.current;
      if (completedWrite?.externalChangeRevision === externalChangeRevisionRef.current) {
        setExternalChange(false);
      }
      activeWriteRef.current = null;
    },
    onPhase: (phase, message) => {
      if (phase === "conflict" || phase === "error") activeWriteRef.current = null;
      setSaveState(phase);
      setSaveMessage(message);
    },
  }), [filePath, writeBuffer, writeThroughShell, fetchContent]);
  // `applyBase` and `setDraftAndDirty` are not dependencies: the first is a
  // `useCallback(..., [])` that reaches the machine through its ref, the second is
  // reached through a ref precisely because its identity moves with the caller's inline
  // `onDraftChange`. Naming either here rebuilds the machine on a render, and a rebuilt
  // machine has lost the buffer it was protecting, the revision count, the write in
  // flight, and the disk's version.
  autoSaveRef.current = autoSave;

  /**
   * A machine born in the middle of a document's life is seeded with the document's
   * facts: the words in the buffer, and the version of the disk its predecessor knew.
   *
   * Without the seed, a machine created after the reader has typed holds nothing, and
   * `save()` on an empty buffer answers *false* and writes nothing — the header's Save,
   * Cmd+S and the row's button all become silent no-ops, which is the failure this
   * file's rules were written against. With auto save on, the old machine's closing
   * flush hid the whole class; with the switch off, the words stay in the buffer and a
   * press must land.
   *
   * The base goes first: the buffer is what arms the quiet period, and a write that
   * goes out for it must carry the version the disk holds, not none.
   */
  useEffect(() => {
    autoSave.setBase(baseMirrorRef.current, { authoritative: true });
    autoSave.setContent(draftRef.current);
    // A React development mount runs this setup, then the cleanup below (which
    // stops the machine), then this setup again. The stop is the document going
    // away; this setup is the document being here, so the machine is re-opened and
    // the quiet period the seed cannot arm (an unchanged `setContent` is a no-op)
    // is armed again. Without it every save's answer was dropped as a stale one:
    // the disk was written, the base never moved, and the watcher's frame for the
    // app's own save read as an outside change on every keystroke.
    autoSave.activate();
  }, [autoSave]);

  // The document identity is over: a tab switch, a close, an unmount. Write what
  // the buffer is holding, and drop any answer still on its way — a response for
  // the old document must not touch the buffer that replaced it.
  //
  // Auto save off removes the flush for a document that has a path: a tab closing
  // is not a request to write the file, and a switch that says *the reader saves*
  // must not write on a close. The buffer is not abandoned — the draft and the
  // tab's unsaved dot keep it — and the scratch buffer the shell can write where it
  // lies is still flushed: its temp file is how an untitled buffer survives, not a
  // file the reader owns.
  useEffect(() => () => {
    const shellBacked = Boolean(shellWriterRef.current);
    void autoSave.stop({
      flush: readEditorAutoSave() ? (!untitledRef.current || shellBacked) : shellBacked,
    }).finally(() => {
      // The machine's last word on the buffer, handed to the shell.
      //
      // The shell's tab record carries the unsaved dot, the close-tab confirm, the
      // dirty list that Find and Replace refuses, and the parked-text accounting, and
      // it learns the flag from an effect — the report an unmounted component cannot
      // run. So the switch that flushed the buffer to the disk left the tab saying
      // *unsaved* for a file the disk already held: the dot stayed, closing asked about
      // nothing, and the file sat in the refused list until the tab was opened again.
      // `isPending()` is the machine's own truth — the buffer against the revision the
      // disk is known to hold — so it says clean for a flush that wrote, and stays
      // dirty for the flush that auto save refuses, for the scratch buffer with no
      // writer, and for a write the server refused.
      //
      // After `stop()` settles, not before: a flush in the middle has not answered yet.
      // A stop React re-ran on a live mount (`StrictMode`) lands here too, and answers
      // the same question the same way — the buffer is still the disk's to get.
      onDirtyChangeRef.current?.(autoSave.isPending());
    });
  }, [autoSave]);

  const saveDraft = useCallback(async (options: { overwrite?: boolean } = {}) => {
    if (draftRef.current === null) return false;
    return autoSave.save(options);
  }, [autoSave]);

  const reloadDraft = useCallback(() => {
    externalChangeRevisionRef.current += 1;
    setDraftAndDirty(null);
    setExternalChange(false);
    setSaveState("clean");
    void fetchContent(filePath, { reason: "reload" });
  }, [filePath, fetchContent, setDraftAndDirty]);

  /**
   * The temp file's save: the shell opens the app's folder window, then its name
   * field, then writes the buffer through the server (it owns the tabs, and the
   * saved temp file becomes the file's tab, so the editor on screen is the file).
   * The buffer stays on a cancel — nothing was written, and a document that empties
   * itself when the dialog is dismissed is a lost afternoon.
   */
  /**
   * The shell's Save As, read through a ref.
   *
   * The panel has columns, and each column's temp tab carries its own saver, so this
   * prop is a closure made for one tab. A window listener that depends on the prop
   * unbinds and rebinds on every render of every column; the ref keeps the one
   * listener reading the saver the tab has now.
   */
  const saveAsRef = useRef(onSaveAs);
  useEffect(() => { saveAsRef.current = onSaveAs; }, [onSaveAs]);

  const saveUntitled = useCallback(async () => {
    const saveAs = saveAsRef.current;
    if (!saveAs) return;
    // The words the shell is asked to write, taken before the panel opens. The viewer's
    // own record of the document is set to the same bytes, so the editor never shows an
    // older text than the one that landed.
    const buffer = draftRef.current ?? "";
    setSaveState("saving");
    setSaveMessage(null);
    try {
      const saved = await saveAs();
      if (saved) {
        // Where the document lives now decides what the buffer owes the disk.
        //
        //  - The tab gained a path (the shell's panel wrote a scratch buffer and the tab
        //    became the file's tab): the disk holds the buffer, so the buffer is clean.
        //  - The shell wrote the file the browser picked, through its handle: same fact,
        //    written a different way.
        //  - Neither — the buffer left through the browser's own download, and no browser
        //    says where those bytes landed. The tab is not saved, and the dot stays on.
        //
        // What must never happen is the shape this replaces: clearing the buffer of a
        // document that has no path. `value={draft ?? content}` and a pathless document's
        // `content` is empty, so clearing it painted the reader an empty editor over the
        // words they had just saved — "I pressed Save and my file was deleted".
        const writesInPlace = Boolean(filePathRef.current) || Boolean(shellWriterRef.current);
        setData((current) => (current ? { ...current, content: buffer } : current));
        if (writesInPlace) setDraftAndDirty(null);
        setSaveState(writesInPlace ? "saved" : (dirty ? "dirty" : "clean"));
      } else {
        setSaveState(dirty ? "dirty" : "clean");
      }
    } catch (saveError) {
      setSaveState("error");
      setSaveMessage(saveError instanceof Error ? saveError.message : String(saveError));
    }
  }, [dirty, setDraftAndDirty]);

  /**
   * Does this key event belong to **this** viewer: its target sits in the row, or the focused
   * element is inside it. The window's capture-phase listener runs in every viewer the panel
   * keeps mounted, so ownership is the whole gate — a listener that answers for all of them
   * writes, undoes and redoes every open file at once.
   */
  const aimsAtThisViewer = useCallback((target: EventTarget | null) => {
    const row = viewerRowRef.current;
    if (!row) return false;
    const node = target instanceof Element ? target : null;
    const focused = document.activeElement;
    return (node?.closest(".file-viewer-shell") ?? null) === row || (focused != null && row.contains(focused));
  }, []);

  /**
   * Cmd/Ctrl+S, for the whole of the viewer.
   *
   * This used to be a `keydown` listener on `window`, in **capture**, in every viewer
   * the panel keeps mounted. Every mounted document answered the key: Ctrl+S in one
   * file saved every open file, and asked the OS panel for every scratch buffer in
   * the strip. One gesture has one owner, and the owner is picked by **where the key is
   * aimed**:
   *
   *  - the editor owns it while the caret is in a buffer. Monaco's binding is scoped
   *    to the focused editor, and `onSave` routes it by what the document is
   *    (`untitled ? saveUntitled() : saveDraft()`); a press Monaco consumes is consumed
   *    and never runs this handler;
   *  - this handler owns it when the press is aimed at **this** viewer: the event's
   *    target inside its `.file-viewer-shell`, or the focus this viewer holds — the
   *    toolbar, the read view, the status row, and the editor whose chord Monaco answers
   *    with nothing. A viewer mounted in a hidden column, and a viewer in the other
   *    column, are not asked: the listener is on the window in **capture**, and the gate
   *    is ownership, never a broadcast.
   *
   * When both answer the same press, the machine serializes the write and the buffer's
   * clean version makes the second press a no-op, so the doubling stays silent. The
   * widening is the point: with the app's auto save switched off, the row's Save chip
   * and this gesture are the only ways to write the buffer, and a Command-S that landed
   * on the toolbar, the preview, or an editor whose event never reached a handler used
   * to answer nothing at all.
   */
  const saveFromGesture = useCallback((event: KeyboardEvent) => {
    if (displayModeRef.current !== "edit" && !editableDiffRef.current) return;
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return;
    if (!aimsAtThisViewer(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    // A document the shell can write where it lies (a file with a path, the browser's
    // picked file with a live handle) is written by the machine, which owns the rhythm
    // and the refusals. Only a document with no place of its own asks the shell for a
    // panel — and a press that answered nothing, which `saveDraft()` is for a buffer
    // the machine will not save, is the bug this routing exists to prevent.
    if (untitledRef.current && !shellWriterRef.current) {
      void saveUntitled();
      return;
    }
    void saveDraft();
  }, [aimsAtThisViewer, saveDraft, saveUntitled]);

  /**
   * Undo and redo in the Diff pane's right column, on the chords the record gives the app's
   * `pi.editor.undo` / `pi.editor.redo` (the Keyboard Shortcuts page edits those; the shipped
   * defaults sit under them).
   *
   * Monaco's own chord cannot do this here: its `undo` is a `MultiCommand` whose first
   * implementation asks the **code editor service** which editor has text focus, and in a
   * standalone page that service does not know a diff editor's sub-editors, so the keystroke
   * falls through to the browser's `execCommand('undo')` on Monaco's hidden textarea. Measured
   * in the pane: twelve pressings, `model.canUndo()` true throughout, nothing given back — and
   * the textarea's native undo can hand an old snapshot of one line back to the buffer, which is
   * a mangling, not an undo. The pane hands over its two gestures, and the reader's document
   * moves by its own undo stack.
   *
   * The `Edit` tab is not in this gate: it is a `CodeEditor`, and Monaco's chord reaches it.
   * The app has never intercepted its undo, and does not start.
   */
  const undoRedoFromGesture = useCallback((event: KeyboardEvent) => {
    if (!editableDiffRef.current) return;
    const key = event.key.toLowerCase();
    if (key !== "z") return;
    if (!aimsAtThisViewer(event.target)) return;
    const step = diffUndoRedoRef.current;
    if (!step) return;
    const mac = currentPlatform() === "mac";
    // `mod` is the platform's primary key (⌘ on the Mac, Ctrl elsewhere) and the other one
    // names a different chord; a chord that does not name a pressed key does not match.
    const primary = mac ? event.metaKey : event.ctrlKey;
    const foreign = mac ? event.ctrlKey : event.metaKey;
    const chords = piDeskChords();
    const matches = (id: string, fallback: string) => {
      const parsed = parseKeybinding(chords[id]?.[0] ?? fallback);
      const chord = parsed.error ? null : parsed.chords[0];
      if (!chord || chord.key !== key || foreign) return false;
      const wants = new Set(chord.modifiers);
      if (wants.has("mod") ? !primary : primary) return false;
      if (wants.has("shift") !== event.shiftKey) return false;
      if (wants.has("alt") !== event.altKey) return false;
      if (wants.has("ctrl") && !event.ctrlKey) return false;
      return true;
    };
    if (matches("pi.editor.undo", "mod+z")) {
      event.preventDefault();
      event.stopPropagation();
      step.undo();
      return;
    }
    if (matches("pi.editor.redo", "mod+shift+z")) {
      event.preventDefault();
      event.stopPropagation();
      step.redo();
    }
  }, [aimsAtThisViewer]);

  const viewerRowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // **Capture, on `window`.** The key has to reach the viewer before the editor
    // resolves its own chord: the Keyboard Shortcuts record gives `pi.editor.save` its
    // `mod+s`, and a registered chord that answers nothing (a precondition the focused
    // element does not satisfy, a webview that hands the event to the document) leaves
    // the reader's press consumed and no write — the exact report behind a Command-S
    // that does nothing while the row's Save chip writes. Capture on `window` runs in
    // every viewer the panel keeps mounted, so the answer is gated by **ownership**:
    // only the viewer that holds the focused element, or owns the event's target, acts.
    // The ownership gate is the whole point — the window capture listener this family
    // replaced saved every open file at once and opened the OS panel for every scratch
    // buffer in the strip.
    window.addEventListener("keydown", saveFromGesture, true);
    window.addEventListener("keydown", undoRedoFromGesture, true);
    return () => {
      window.removeEventListener("keydown", saveFromGesture, true);
      window.removeEventListener("keydown", undoRedoFromGesture, true);
    };
  }, [saveFromGesture, undoRedoFromGesture]);

  // The editor saves itself, one second after the typing stops. A Save button in a
  // row of its own asked the reader to press it for every keystroke they made; the
  // buffer is the document, and the document is saved. Cmd+S keeps working, and a
  // save that was refused (the file changed under us, a write that failed) stops
  // the loop and is stated in the toolbar with its Reload / Overwrite. The quiet
  // period, the serialization and the follow-up live in the machine, not in an
  // effect here: an effect keyed on `saveState` re-armed on the saving→saved
  // transition, which is the shape that lost the keystroke typed mid-save.

  /**
   * The comparison pair, read from disk.
   *
   * Its own fetcher, because its own reasons: the working tree's fetcher is keyed
   * on the panel's folder and on the finished-run signal, and a pair of files on
   * disk has no working tree — the shape that shared one callback refetched the
   * whole pair (two files read and up to 4 MB transferred) every time the panel
   * changed folder or an agent run ended.
   */
  const fetchCompareDiff = useCallback(async (targetPath: string, pairWith: string) => {
    preloadMonacoDiffForPaths([targetPath, pairWith]);
    const requestId = ++gitDiffRequestRef.current;
    compareAbortRef.current?.abort();
    const controller = new AbortController();
    compareAbortRef.current = controller;
    setGitDiffLoading(true);
    setCompareState({ status: "pending" });
    try {
      const params = new URLSearchParams({ a: targetPath, b: pairWith });
      // Disk state, asked now: a comparison answered from the browser's cache is a
      // pane showing bytes the disk no longer holds.
      const response = await fetch(`/api/files/compare?${params.toString()}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const next = await response.json() as {
        identical?: boolean;
        aContent?: string;
        bContent?: string;
        error?: string;
        code?: CompareFailureCode;
      };
      if (requestId !== gitDiffRequestRef.current) return;
      // The pair's two sides, when the answer carries them: the Diff mode hands
      // them to Monaco's diff editor instead of the patch's rows.
      const sides = typeof next.aContent === "string" && typeof next.bContent === "string"
        ? { original: next.aContent, modified: next.bContent }
        : null;
      if (!response.ok) {
        // A refusal is the answer, not a missing diff: the pane names it and the
        // tab stays a comparison.
        setGitDiff(null);
        setCompareState({ status: "failed", code: next.code });
        return;
      }
      setGitDiff(sides ? { supported: true, ...sides } : null);
      setCompareState(sides
        ? { status: next.identical ? "identical" : "ok" }
        : { status: "failed" });
    } catch {
      // A cancelled pair is not a failed pair: the reader moved to another file,
      // another partner, or closed the tab, and saying "the comparison did not
      // load" over that is a refusal about a request the app itself retired.
      if (controller.signal.aborted) return;
      if (requestId === gitDiffRequestRef.current) {
        setGitDiff(null);
        setCompareState({ status: "failed" });
      }
    } finally {
      if (compareAbortRef.current === controller) compareAbortRef.current = null;
      if (requestId === gitDiffRequestRef.current) {
        setGitDiffLoading(false);
        setGitDiffResolved(true);
      }
    }
  }, []);

  // The tab closing, the panel closing, a session switch that unmounts this viewer:
  // the request goes with it, and the answer that never arrives changes no state.
  useEffect(() => () => compareAbortRef.current?.abort(), []);

  const fetchGitDiff = useCallback(async (targetPath: string) => {
    preloadMonacoDiffForPaths([targetPath]);
    const requestId = ++gitDiffRequestRef.current;
    setGitDiffLoading(true);
    if (!cwd) {
      setGitDiff(null);
      setGitDiffLoading(false);
      setGitDiffResolved(true);
      return;
    }

    try {
      const params = new URLSearchParams({ cwd, path: targetPath });
      if (diffCommitSha) params.set("ref", diffCommitSha);
      const response = await fetch(`/api/git/diff?${params.toString()}`);
      const next = await response.json() as GitFileDiffResponse & { error?: string; reason?: string };
      if (requestId !== gitDiffRequestRef.current) return;
      // An answer is a diff when it carries something to render: a patch, or the
      // two sides Monaco diffs itself. A file past the patch's size cap answers
      // with the pair and no patch at all, so a rule that asks only for a patch
      // throws that answer away — the tab then reads as "no changes" on a file
      // the repository says is modified.
      const usable = response.ok
        && next.supported
        && (typeof next.patch === "string"
          || (typeof next.original === "string" && typeof next.modified === "string"));
      setGitDiff(usable ? next : null);
      setGitDiffDenial(!response.ok && next.reason ? next.reason : null);
    } catch {
      if (requestId === gitDiffRequestRef.current) {
        setGitDiff(null);
        setGitDiffDenial(null);
      }
    } finally {
      if (requestId === gitDiffRequestRef.current) {
        setGitDiffLoading(false);
        setGitDiffResolved(true);
      }
    }
  }, [cwd, diffCommitSha]);

  // The session's own record of the file, for the same diff view. A committed
  // change, or a file outside the repository, has no git diff; the session's
  // tool calls do.
  const fetchSessionDiff = useCallback(async (targetPath: string, sessionId: string) => {
    const requestId = ++sessionDiffRequestRef.current;
    setSessionDiffLoading(true);
    try {
      const params = new URLSearchParams({ path: targetPath });
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file-diff?${params.toString()}`);
      const next = await response.json() as SessionFileDiffResponse & { error?: string };
      if (requestId !== sessionDiffRequestRef.current) return;
      setSessionDiff(response.ok && next.supported && typeof next.patch === "string" ? next : null);
    } catch {
      if (requestId === sessionDiffRequestRef.current) setSessionDiff(null);
    } finally {
      if (requestId === sessionDiffRequestRef.current) {
        setSessionDiffLoading(false);
        setSessionDiffResolved(true);
      }
    }
  }, []);

  // Reset and load the file itself when its identity changes. Live watching is
  // managed separately so pausing it never clears the displayed content.
  useEffect(() => {
    // A temp file has nothing on disk to read: the buffer is the document, and
    // an empty buffer is an empty document — a real one, not a missing file.
    if (untitled) {
      setError(null);
      setData({ content: "", language: "plaintext", size: 0, nextOffset: 0, truncated: false });
      // A scratch buffer is its own whole document: there is no prefix to splice.
      coverageRef.current = { offset: 0, size: 0, partial: false };
      setGitDiff(null);
      setGitDiffResolved(true);
      setSessionDiff(null);
      setSessionDiffResolved(true);
      setPreferGitDiff(false);
      setWatching(false);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setReadFailure(null);
    setData(null);
    // The new document's prefix is unknown until its read applies: a coverage left
    // over from the previous file would splice the wrong file's tail.
    coverageRef.current = null;
    setGitDiff(null);
    setGitDiffResolved(false);
    setCompareState(compareWith ? { status: "pending" } : null);
    setSessionDiff(null);
    setSessionDiffResolved(diffSessionId ? false : true);
    setPreferGitDiff(false);
    setWatching(false);

    fetchContent(filePath, { reason: "open" }).finally(() => {
      if (active) setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [filePath, fetchContent, sourceSessionId, diffSessionId, compareWith, untitled]);

  /**
   * Ask again about this file's diff: the working tree, the comparison pair, the session's
   * record — whichever of them this tab reads.
   *
   * Two gestures ask it. The watcher's frame, through `synchronize` below, because the disk
   * moved under a buffer with none of our words in it. And the header's File Mode button, as
   * its list opens (2026-01, by request), because that list's rows are the views this file
   * **has**, and `Diff` is one of them only while an answer says there is a change: a tab
   * opened on a clean file answered "no diff", the reader then edited the file (auto save
   * wrote it, the agent wrote it, a second window wrote it), and the click opened the same
   * list as before — no `Diff` row on a file the repository calls modified.
   */
  const refreshDiff = useCallback(() => {
    // A buffer with no path has no record to diff against: the ask would be the
    // working tree's word on a file the repository has never seen.
    if (untitled) return;
    if (compareWith) void fetchCompareDiff(filePath, compareWith);
    else void fetchGitDiff(filePath);
    if (diffSessionId) void fetchSessionDiff(filePath, diffSessionId);
  }, [untitled, compareWith, fetchCompareDiff, fetchGitDiff, filePath, diffSessionId, fetchSessionDiff]);
  refreshDiffRef.current = refreshDiff;

  const synchronize = () => {
    // The watcher reported a disk the editor has not seen, for a buffer with nothing of
    // ours in it: this read is the disk's word, and it moves the base.
    void fetchContent(filePath, { reason: "watcher" });
    refreshDiff();
  };

  useFileWatch(filePath, sourceSessionId, watchEnabled && !untitled, {
    onConnected: ({ changed }) => {
      setWatching(true);
      // The stream opens only after the server's watchers exist. Reading now closes
      // the gap between the last snapshot and live events — and only for a file
      // whose signature is not what this viewer last read. A reconnect of the
      // shared stream is not a modification of every open file: the old shape
      // re-read the content, the git diff and the session diff of each of them,
      // for every tab, on every reconnect, on a page whose six HTTP/1.1
      // connections are already held by the session's stream, the terminals and
      // the git watchers.
      if (changed) synchronize();
    },
    onChange: (info) => {
      // An exact request ID is the only reliable way to identify this viewer's own
      // in-flight write. A server-side self flag alone is insufficient because other
      // browser windows share the same server process.
      if (info.selfWriteId && info.selfWriteId === activeWriteRef.current?.id) return;
      const frameStamp = baseFromStamp({ version: info.version, mtime: info.mtime });
      const known = autoSaveRef.current?.base() ?? null;
      // The save version is intentionally only mtime+size for optimistic writes.
      // It is not a unique filesystem identity: two same-size writes in one
      // millisecond can share it. New watcher frames also carry ctime/inode, so only
      // suppress an equal version when those stronger identity fields are absent
      // (compatibility with older servers).
      const hasFilesystemIdentity = info.ctimeMs !== undefined || info.ino !== undefined;
      if (frameStamp && known && frameStamp.version === known.version && !hasFilesystemIdentity) return;
      // Unsaved edits win over a disk write the editor has not seen: the bar
      // offers the reload, and a save against a version the disk left is refused by
      // the route rather than overwriting what arrived.
      if (draftRef.current !== null) {
        externalChangeRevisionRef.current += 1;
        setExternalChange(true);
        return;
      }
      synchronize();
      // The served preview reads from disk itself; reload it on real changes
      // only (not on "connected", which would wipe what the user typed into it).
      setHtmlPreviewRevision((revision) => revision + 1);
    },
    onDisconnected: () => setWatching(false),
  });

  // The session's record of this file, asked for only when a card named the
  // session. The file watcher refreshes it alongside the git diff.
  useEffect(() => {
    if (!diffSessionId) return;
    void fetchSessionDiff(filePath, diffSessionId);
  }, [diffSessionId, fetchSessionDiff, filePath, gitRefreshKey]);

  // The diff's own identity: the file, the repository, the comparison pair, the
  // session whose record is offered, and the commit the tab was opened from. Any
  // of them moving means the answer on screen describes something else, so it is
  // dropped before the next request lands. Two shapes of the report live here:
  // clicking the same path in another commit kept the first commit's diff (the
  // fetch callback did not name the commit, so nothing asked again), and a
  // refusal for one path — a link that escapes the root — was shown as the state
  // of the next file the tab opened, because the denial was the one piece of diff
  // state no reset touched.
  const diffIdentity = `${cwd ?? ""}|${filePath ?? ""}|${compareWith ?? ""}|${diffCommitSha ?? ""}|${diffSessionId ?? ""}`;
  useEffect(() => {
    setGitDiff(null);
    setGitDiffDenial(null);
    setGitDiffLoading(false);
    setGitDiffResolved(false);
    setSessionDiff(null);
    setSessionDiffResolved(diffSessionId ? false : true);
    setPreferGitDiff(false);
  }, [diffIdentity, diffSessionId]);

  // The working tree's diff, and the pair's comparison, are asked on their own
  // reasons. The panel's folder and the finished-run signal move a working-tree
  // diff and say nothing about two files on disk, so the two fetches are separate
  // effects: the shared shape re-read the whole comparison pair on every folder
  // switch and every agent run that ended.
  useEffect(() => {
    if (compareWith) return;
    void fetchGitDiff(filePath);
  }, [compareWith, fetchGitDiff, filePath, gitRefreshKey, diffCommitSha]);

  useEffect(() => {
    if (!compareWith) return;
    void fetchCompareDiff(filePath, compareWith);
  }, [compareWith, fetchCompareDiff, filePath]);

  // A large file's answer carries the two sides and no patch (the patch-to-DOM
  // renderer is what a large file could never finish painting), so "there is a
  // diff" is a patch **or** the pair.
  const hasGitDiff = gitDiff?.supported === true
    && (typeof gitDiff.patch === "string" || (typeof gitDiff.original === "string" && typeof gitDiff.modified === "string"));
  const hasSessionDiff = sessionDiff?.supported === true && typeof sessionDiff.patch === "string";
  // A comparison tab is its own kind of view: its answer is `compareState`, and
  // the answer is never "no diff, here is the file".
  const isCompareTab = Boolean(compareWith);
  const compareSettled = !isCompareTab || (compareState !== null && compareState.status !== "pending");
  const compareFailed = isCompareTab && compareState?.status === "failed";
  const compareIdentical = isCompareTab && compareState?.status === "identical";
  /** The refused pair, in the pack's words for the code the route answered with. */
  const compareFailureKey = compareState?.status === "failed" && compareState.code
    ? COMPARE_FAILURE_KEYS[compareState.code]
    : "files.compareLoadFailed";
  /** Both sides of a comparison, in the pane and in the tab's tooltip. */
  const compareLabel = compareWith ? `${filePath} \u2194 ${compareWith}` : "";
  /**
   * The reader's own unsaved words, against the disk's bytes this tab read.
   *
   * "Is there a diff" used to be asked only of the repository and of the session, and
   * neither of them knows about a buffer with edits: type into a clean file and
   * `/api/git/diff` keeps answering the file as it lies on disk, so the File Mode list
   * offered Source, Preview and Edit and no Diff — over a document whose words are not the
   * disk's. The buffer is the third record, and by default it wins: it is the text the
   * reader is looking at. `files.diffSwitchToGit` (the row's own switch) lifts the working
   * tree above it, because that press is a named choice of the repository over the buffer.
   *
   * Only a complete read is a base. A truncated read is a prefix, and a prefix beside a
   * whole buffer is a diff that is one enormous deletion; the preview view applies the same
   * `!data.truncated` rule for the same reason.
   */
  const diskContent = data?.content ?? "";
  const hasBufferDiff = dirty && draft !== null && !data?.truncated && draft !== diskContent;
  // Which record the diff view shows. The reader's own buffer leads while it has edits;
  // then the session's record, because the `Edited files` card that opened this tab counted
  // those calls and a change the agent committed leaves no git diff to show. A file with
  // both offers the switch.
  const diffSource: "session" | "git" | "buffer" = preferGitDiff
    ? "git"
    : hasBufferDiff
      ? "buffer"
      : hasSessionDiff
        ? "session"
        : "git";
  const activeDiff: GitFileDiffResponse | null = diffSource === "buffer"
    ? { supported: true, original: diskContent, modified: draft ?? "" }
    : diffSource === "session" ? sessionDiff : gitDiff;

  /**
   * When the diff's two sides travel with the answer, the Monaco diff editor
   * paints it — virtualized, one diff at any file size — and the patch-to-DOM
   * renderer stays the fallback for the answers that only carry a patch (a
   * session's record of a file).
   */
  const diffHasSides = typeof activeDiff?.original === "string" && typeof activeDiff?.modified === "string";
  const hasDiff = diffSource === "git" ? hasGitDiff : diffSource === "session" ? hasSessionDiff : hasBufferDiff;
  const diffResolved = gitDiffResolved && compareSettled && (!diffSessionId || sessionDiffResolved);
  const diffLoading = gitDiffLoading || (Boolean(diffSessionId) && sessionDiffLoading);
  const isDeletedDiff = hasDiff && activeDiff?.status === "deleted";

  // The diff's two mode rules — demote when the diff answers "no change", restore the
  // diff a caller asked for — sit **below** `effectiveDisplayMode`, because the view a
  // demote lands on is decided from this file's list of views: the read view is switched
  // off (`SOURCE_VIEW_ENABLED`, 2026-12 by request), so a tab that loses its diff — the
  // reader staged the file, the agent committed it — answers a view the app shows, never
  // the read view.

  const viewerContent = data?.content ?? "";
  const sourceLines = useMemo(() => viewerContent.split("\n"), [viewerContent]);
  // The outline. It is a column of the panel, and with no record behind it it
  // starts **closed**: the headings of a Markdown file are the shape of it, and a
  // reader who opened the file to read wants the text, not a second column of
  // contents taking half the width. The toolbar row opens it, and from then on the
  // state is the reader's: it rides the tab's viewer record, so switching to
  // another tab and back (and a reload) finds the column where they left it. The
  // column unmounting is not a request to close it.
  const toggleTocOpen = useCallback(() => {
    // The ref is the state's mirror, as word wrap's is: the next value is read
    // from it, because a side effect must not sit inside a state updater.
    const next = !viewerStateRef.current.tocOpen;
    viewerStateRef.current.tocOpen = next;
    setTocOpen(next);
    reportViewerState();
  }, [reportViewerState]);
  // The outline's width is the reader's, dragged the way the panel's other columns are:
  // the separator is the column's left edge, the number is kept per device, and the cap is
  // what the row can pay — an outline that reflows the text it points at is a bad way to
  // read a file, so it never takes more than the sheet's 45% share.
  const tocWidthRef = useRef(TOC_DEFAULT_WIDTH);
  /** The header's mode strip, measured for the outline's floor (see `TOC_MIN_WIDTH`). The
   *  strip is conditional markup — a file with a single view has none — so the measurement
   *  answers 0 and the fallback takes over. */
  const modeStripRef = useRef<HTMLDivElement | null>(null);
  const [tocMinWidth, setTocMinWidth] = useState(TOC_MIN_WIDTH);
  const measureTocFloor = useCallback(() => {
    const strip = modeStripRef.current;
    // The floor is the **whole strip**: every tab's drawn width added up, not the switch's
    // own box, and one pixel under that sum (2026-12, by request). A box measured through
    // the header's pressure answered less than the four buttons it draws, and rounding down
    // left the outline a fraction under the row it may not be narrower than. The sum is
    // exactly the buttons' width; `ceil` keeps the floor from landing under it, and the
    // pixel comes off so the column rests a hair inside the strip rather than a hair past it.
    const measured = strip
      ? Math.max(0, Math.ceil([...strip.children].reduce((sum, tab) => sum + tab.getBoundingClientRect().width, 0)) - 1)
      : 0;
    const floor = measured > 0 ? measured : TOC_MIN_WIDTH;
    // The updater answers the same number when nothing moved, so the observer's first
    // frame (it fires on `observe`) never re-renders, and a drag cannot loop on it.
    setTocMinWidth((current) => (Math.abs(current - floor) < 1 ? current : floor));
  }, []);
  const getMaxTocWidth = useCallback(
    () => Math.max(
      tocMinWidth,
      Math.min(TOC_MAX_WIDTH, Math.floor((viewerRowRef.current?.clientWidth ?? 0) * TOC_MAX_ROW_SHARE)),
    ),
    [tocMinWidth],
  );
  const tocResizer = useResizablePanel({
    ariaLabel: t("layout.resizeToc"),
    cssVariable: "--file-toc-width",
    defaultWidth: TOC_DEFAULT_WIDTH,
    getMaxWidth: getMaxTocWidth,
    // The column sits at the row's right edge, so a drag moves its left edge.
    growthDirection: "left",
    maxWidth: TOC_MAX_WIDTH,
    minWidth: tocMinWidth,
    storageKey: "pi-file-toc-width",
    widthRef: tocWidthRef,
  });
  const reclampTocWidth = tocResizer.reclampWidth;
  /** The two numbers the sheet clamps the dragged width by, so the strip's floor and the row's
   *  share cannot disagree on the page the way a static `max-width` made them: the cap has to be
   *  at least the floor, and `getMaxTocWidth` is written that way. */
  const tocCapWidth = getMaxTocWidth();
  useEffect(() => {
    // The two numbers the drag answers moves with the layout: the row's width is the cap,
    // the strip's width is the floor. Both move when the panel's own resizer moves, when the
    // panel is expanded, and when the viewport changes, and the observer is the measurement
    // for each; the reclamp is the answer for the cap.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      measureTocFloor();
      reclampTocWidth();
    });
    const row = viewerRowRef.current;
    const strip = modeStripRef.current;
    if (row) observer.observe(row);
    if (strip) observer.observe(strip);
    return () => observer.disconnect();
  }, [measureTocFloor, reclampTocWidth]);
  // The outline is optional: do not scan a large document until the reader opens it.
  // The panel's own visibility still gates the work, so a closed FileViewer never parses
  // headings in the background.
  const tocHeadings = useMemo(
    () => (previewEnabled && tocOpen ? parseMarkdownHeadings(draft ?? viewerContent) : []),
    [previewEnabled, tocOpen, draft, viewerContent],
  );
  /**
   * The outline's own folding. A heading's line is its key, and a line in the set
   * hides the headings nested under it. The set is empty by default: a document's
   * shape is the reason the outline is open, so it starts fully expanded.
   *
   * The header's button is the same fold applied everywhere at once — every heading
   * that has children — which is what leaves the top-level rows on screen and the
   * rest one click away. It is not the outline's open/closed state (that is
   * `tocOpen`, and the toolbar owns it): collapsing the headings keeps the column,
   * and a 2 000-line document's 200-row outline becomes a table of its chapters.
   */
  const [collapsedTocHeadings, setCollapsedTocHeadings] = useState<Set<string>>(() => new Set());
  // A heading is foldable when the heading after it sits deeper — the rows between
  // them are its subtree.
  const tocFoldableKeys = useMemo(() => {
    const keys = new Set<string>();
    for (let i = 0; i < tocHeadings.length; i++) {
      const next = tocHeadings[i + 1];
      if (next && next.level > tocHeadings[i].level) keys.add(String(tocHeadings[i].line));
    }
    return keys;
  }, [tocHeadings]);
  /** The outline with the folded subtrees taken out, and each row's disc state. */
  const tocRows = useMemo(() => {
    const rows: { heading: MarkdownHeading; foldable: boolean; folded: boolean }[] = [];
    // Rows deeper than this are inside a folded heading. A row at or above the
    // boundary is rendered and ends the fold: siblings of the folded heading are
    // never hidden by it.
    let hiddenBelow = Number.POSITIVE_INFINITY;
    for (let i = 0; i < tocHeadings.length; i++) {
      const heading = tocHeadings[i];
      if (heading.level > hiddenBelow) continue;
      const key = String(heading.line);
      const folded = collapsedTocHeadings.has(key);
      rows.push({ heading, foldable: tocFoldableKeys.has(key), folded });
      hiddenBelow = folded ? heading.level : Number.POSITIVE_INFINITY;
    }
    return rows;
  }, [tocHeadings, tocFoldableKeys, collapsedTocHeadings]);
  const tocHeadingsCollapsed = collapsedTocHeadings.size > 0;
  const toggleTocHeadings = useCallback(() => {
    setCollapsedTocHeadings((current) => (current.size > 0 ? new Set<string>() : new Set(tocFoldableKeys)));
  }, [tocFoldableKeys]);
  const toggleTocHeading = useCallback((line: number) => {
    setCollapsedTocHeadings((current) => {
      const next = new Set(current);
      const key = String(line);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const revealTocHeading = useCallback((heading: MarkdownHeading) => {
    const editor = editorRef.current;
    if (editor) {
      editor.revealLine(heading.line);
      return;
    }
    // The preview renders the document, so the outline's Nth heading is its Nth
    // heading element: the same reading, the same target.
    const node = contentRef.current?.querySelectorAll("h1,h2,h3,h4,h5,h6")[heading.index];
    node?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);
  const language = data?.language ?? "text";
  /**
   * The language this document is **treated as**: the reader's mode pick when the tab
   * carries one, the language the read answered otherwise.
   *
   * A temp file has no extension, so the read answers `plaintext` and the buffer's
   * language is entirely the reader's choice — `CodeEditor` colours and registers the
   * Markdown commands from `languageOverride ?? languageForPath(filePath)`, and a new
   * temp tab starts on `UNTITLED_DEFAULT_LANGUAGE`. Gates that asked "is this Markdown?"
   * of the read alone therefore answered no for the one document whose language is
   * always a choice: a Markdown temp buffer got a coloured editor, its Markdown
   * commands, its table of contents and its outline nowhere in the header, while a
   * `.md` file on disk showed all of them.
   *
   * Only an explicit pick moves the answer: with no override the read's own language
   * still decides, so every file with a path keeps the view it always had.
   */
  const documentLanguage = languageOverride ?? language;
  const isBinary = data?.binary === true;
  const isDelimitedTable = !isBinary && isDelimitedTablePath(filePath);
  const isHtml = !isBinary && language === "html";
  const isMarkdown = !isBinary && documentLanguage === "markdown";
  const htmlHasScripts = isHtml && /<script\b/i.test(viewerContent);
  const htmlPreviewUrl = getFileApiUrl(filePath, "serve", sourceSessionId, { v: htmlPreviewRevision });
  // A CSV/TSV table renders from its first chunk too (DelimitedTable marks it incomplete).
  const hasPreview = isDelimitedTable || (!data?.truncated && (isHtml || isMarkdown));
  /**
   * What the editor can hold, read **here** because the mode below is decided from
   * it: the desktop app opens a file in `Edit`, and a file the editor cannot hold
   * (bytes, a deleted file) must not open in a tab with no editor. Above the
   * loading, error and empty returns below, as every hook is.
   */
  // A comparison is a reading view: the pair sits side by side, and neither file
  // is the reader's document to edit. The shape this replaced offered Edit, which
  // opened a **second** live draft of the left file — the plain `file:<path>` tab
  // keeps its own — each on its own auto-save, so whichever saved last answered
  // the other, and the tab labelled "a ↔ b" wrote a file.
  const canEdit = !compareWith
    && (untitled || (!isBinary && !isDeletedDiff && isEditableExtension(filePath)));
  // Only the first chunk of a large file is loaded, so preview is unavailable
  // until the rest arrives; a preview default falls back to the file's next view
  // instead of rendering a partial document. The mode returns to preview once the whole
  // file is loaded, and the switch keeps showing the fallback as active meanwhile. The
  // editor falls back the same way when the file has none of it.

  /**
   * The views this file has, in the order the header's File Mode menu draws them, and the
   * view to fall back to when the asked one is not among them.
   *
   * The list is computed **here** because the mode below is decided from it, and the two
   * diff effects under it are the mode's own rule. `displayModes` is the menu's list:
   * `offeredFileDisplayModes` takes out any view the app has switched off, and the read
   * view is switched off (2026-12, by request), so no file ever offers `Source` and no
   * rule can land a tab in it. `fallbackDisplayMode` is what every "the asked view is
   * gone" rule answers with — the diff that resolved to no change, the preview whose
   * bytes have not all arrived, the buffer a binary file cannot open.
   */
  const fileViewModes: DisplayMode[] = untitled
    // A buffer with no path: nothing to read as source, and no record to diff
    // against. A Markdown buffer still has a rendered form — its words are the
    // document — so Preview sits beside Edit, as it does for the .md file the
    // buffer becomes when it is saved.
    ? (hasPreview ? ["preview" as const, "edit" as const] : ["edit" as const])
    : isDeletedDiff
      ? ["diff"]
      : [
          // The read view is the one switchable view: with `SOURCE_VIEW_ENABLED` off its
          // key is not in the list at all, so the menu has no row for it and the tab has
          // no way to ask for it. The renderer below stays exactly as it was — the switch
          // is the flag, not a deletion.
          ...(SOURCE_VIEW_ENABLED ? (["source"] as const) : []),
          ...(hasPreview ? ["preview" as const] : []),
          // A comparison tab always offers Diff: its answer can be a patch, an
          // "identical" sentence, or a refusal, and all three are about the pair,
          // not about this file on its own.
          ...(hasDiff || isCompareTab ? ["diff" as const] : []),
          ...(canEdit ? ["edit" as const] : []),
        ];
  const displayModes = offeredFileDisplayModes(fileViewModes);
  const fallbackDisplayMode = fallbackFileDisplayMode(displayModes);
  // The mode's writer is a hook above the derived flags, so it reads this file's own
  // fallback through a ref — the same shape the path and the shell writer use. A writer
  // that named its fallback in the hook's dependency list would re-create the writer on
  // every read and re-fire every effect that takes it.
  fallbackDisplayModeRef.current = fallbackDisplayMode;
  /**
   * The diff has answered "no change" — the predicate the demote effect writes into state,
   * asked here too so the render and the effect give the same view in the same frame. A
   * tab whose diff disappeared must never fall through to the read view's renderer while
   * it waits for the effect.
   */
  // A changed-file row explicitly asks for Diff. Keep that requested view even if
  // the first diff read races the repository's status snapshot and briefly reports no
  // change; silently demoting it to Edit defeats the action the row just performed.
  const preserveRequestedDiff = initialDisplayMode === "diff";
  const diffDemoted = !preserveRequestedDiff
    && diffResolved && !diffLoading && !hasDiff && !gitDiffDenial && !compareFailed;
  const effectiveDisplayMode = isDeletedDiff
    ? "diff"
    : displayMode === "diff" && diffDemoted
      ? fallbackDisplayMode
      : displayMode === "preview" && !hasPreview
        ? fallbackDisplayMode
        : displayMode === "edit" && !canEdit
          ? fallbackDisplayMode
          : !isFileDisplayModeEnabled(displayMode)
            ? fallbackDisplayMode
            : displayMode;

  // Keep the viewer mounted to preserve editor and tab state, but suspend all
  // expensive preview preparation while its containing panel is closed.
  const previewWords = untitled ? (draft ?? "") : (data?.content ?? "");
  const shouldRenderMarkdownPreview =
    previewEnabled && effectiveDisplayMode === "preview" && isMarkdown && hasPreview;
  const markdownPreview = useMemo(
    () => (shouldRenderMarkdownPreview ? normalizeDisplayMath(previewWords) : ""),
    [shouldRenderMarkdownPreview, previewWords],
  );
  const frontmatter = useMemo(
    () => (shouldRenderMarkdownPreview ? parseFrontmatter(previewWords) : null),
    [shouldRenderMarkdownPreview, previewWords],
  );
  const deferMarkdownCodeHighlight = previewWords.length >= 32_000;

  useEffect(() => {
    // A refusal is not "this file has no change": the diff mode stays, and the
    // pane says what the refusal was. The same rule covers a comparison whose
    // pair could not be read: `Compare with X` that quietly became a text editor
    // is the regression this line guards. A re-check that is still out is not an
    // answer either: the button's open asks one on a file the reader believes is
    // changed, and a mode that demotes on the way to the news is a view that
    // blinks out under a click.
    //
    // The demote's target is this file's own next view, asked of `fallbackDisplayMode`:
    // staging a file in `Diff` leaves no diff, and the tab answers `Preview` (a rendered
    // document) or `Edit` (a buffer) — never the read view the app no longer shows.
    if (diffDemoted && displayMode === "diff") {
      updateDisplayMode(fallbackDisplayMode);
    }
  }, [displayMode, diffDemoted, fallbackDisplayMode, updateDisplayMode]);

  // Wait for the diff requests before restoring diff mode so the unresolved
  // placeholder cannot immediately demote it away.
  useEffect(() => {
    if (autoDiffAppliedRef.current) return;
    if (requestedInitialDisplayMode !== "diff") return;
    if (!hasDiff && !compareFailed) return;
    autoDiffAppliedRef.current = true;
    updateDisplayMode("diff");
  }, [requestedInitialDisplayMode, hasDiff, compareFailed, updateDisplayMode]);


  /**
   * The Diff pane's right column **is this file**, so the pane is the place to edit
   * it.
   *
   * The working tree's diff answers with the file's own bytes on the right, and a
   * buffer diff answers with the reader's unsaved words: the left side is a record,
   * the right side is the document. A pane that shows a document and refuses keystrokes
   * is the report this answers — a file opened in `Diff` could not be edited, and the
   * change the reader came to read could not be fixed where it was written.
   *
   * What is **not** in this list is each shape where the right column is somebody
   * else's text: a **commit** tab (its pair is the commit's copy and its parent's, and
   * writing those bytes to the working file would paste history into the present), a
   * comparison (`a ↔ b` — two files on disk, neither the reader's
   * document, and a second live draft of the left file is the regression that note
   * names), a session's record (its right side is the bytes that session wrote, not
   * the file now), a deleted file, a binary, a read that has not landed or stopped at
   * a prefix (the pane's right column is the viewer's read of the file, so a prefix
   * would paint a truncated document and answer "is this buffer clean?" against a
   * prefix), and a path the editor will not hold.
   */
  const diffEditable = effectiveDisplayMode === "diff"
    && !diffCommitSha
    && !isCompareTab
    && canEdit
    && !isDeletedDiff
    && data !== null
    && !data.truncated
    && diffHasSides
    && (diffSource === "git" || diffSource === "buffer");
  editableDiffRef.current = diffEditable;

  /** The working tree's answer carries a usable pair, so it can be the baseline. */
  const gitDiffHasSides = typeof gitDiff?.original === "string" && typeof gitDiff?.modified === "string";
  /**
   * The pair the pane paints, and the record it is read from.
   *
   * The source rule above lets a buffer with edits outrank the working tree, and for a
   * reading view that is right: the words on screen are the reader's. In a pane you type
   * in the same rule moves the **left** column from HEAD's copy to the disk's on the
   * first keystroke, so the diff changes shape under the hand that is editing it. While
   * the pane is editable the baseline stays the record's and only the right side follows
   * the buffer. `diffPaneSource` is what the pane says about itself in the same breath —
   * its note row, its switch, and the pair, always one story.
   */
  const diffPaneSource: "session" | "git" | "buffer" = diffEditable && gitDiffHasSides ? "git" : diffSource;
  const diffPaneBasis = diffPaneSource === "git" ? gitDiff : diffPaneSource === "session" ? sessionDiff : null;
  const diffPane = diffPaneSource === "buffer"
    ? { original: diskContent, modified: draft ?? diskContent }
    : typeof diffPaneBasis?.original === "string" && typeof diffPaneBasis?.modified === "string"
      ? { original: diffPaneBasis.original, modified: diffPaneBasis.modified }
      : null;
  /**
   * The right column: the document's own words.
   *
   * While the pane is editable, the text it shows is the viewer's read of the file
   * plus whatever the reader has typed — never the diff answer's `modified`. The two
   * are the same bytes a moment later, but a write's settle clears the buffer a full
   * beat before the working tree's answer is re-read: painted from the record, the
   * column shows the **pre-write** text for that beat, which is the reader's words
   * vanishing at the moment they are saved, and a pair rebuilt under the typing hand.
   */
  const diffPaneModified = diffEditable ? (draft ?? diskContent) : (diffPane?.modified ?? "");

  /**
   * A keystroke in the Diff pane's right column is a keystroke in the file.
   *
   * One rule with the `Edit` tab, on purpose: the words are the buffer, the buffer is
   * what auto save writes, the tab's dot is the unsaved mark, and the disk's text is
   * the thing a keystroke has to return to before the buffer counts as clean again.
   */
  const handleDiffEdit = useCallback((value: string) => {
    if (!editableDiffRef.current) return;
    const disk = dataRef.current?.content ?? "";
    if (value === (draftRef.current ?? disk)) return;
    setDraftAndDirty(value === disk ? null : value);
  }, [setDraftAndDirty]);

  /**
   * The document's language and indentation, as the header shows them.
   *
   * The **choices** are the tab's (`languageOverride`, `indentOverride`), because the
   * panel shows one document at a time and a setting kept on the editor would be one
   * setting for every file that passes through it. What lives here is the shape of the
   * menus: the languages Monaco can be told, and the indentation the file itself shows.
   * The second is what the indentation row reports when the reader has chosen nothing,
   * and the difference between "the file's 4" and "your 4" is the whole content of the
   * menu.
   *
   * The language list is asked for when the menu is opened, not when the file is: the
   * full set is Monaco's registry, and a reader who never opens the menu never pays for
   * the tokenizers behind it.
   */
  const documentId = documentKey ?? filePath;
  const activeLanguage = languageOverride ?? languageForPath(filePath);
  const [languageOptions, setLanguageOptions] = useState<EditorLanguageOption[] | null>(null);
  const [detectedIndent, setDetectedIndent] = useState<IndentSetting | null>(null);

  const loadLanguageOptions = useCallback(() => {
    if (languageOptions) return;
    const editor = editorRef.current;
    if (!editor) return;
    void editor.listLanguages()
      .then((languages) => {
        if (languages.length > 0) setLanguageOptions(languages);
      })
      // A registry that will not answer leaves the menu with the document's own
      // language in it, which is the list of one the header showed before the row
      // existed. Nothing is lost, and the file is unaffected.
      .catch(() => {});
  }, [languageOptions]);

  // The file's own indentation, read the first time the document is on screen with no
  // choice of the reader's. Read off the editor's model, because that is where Monaco's
  // detection lives: the header's row then says exactly what the Tab key will do.
  useEffect(() => {
    if (indentOverride) return;
    const frame = window.requestAnimationFrame(() => {
      setDetectedIndent(editorRef.current?.detectIndent() ?? null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [documentId, indentOverride, effectiveDisplayMode]);

  /** Re-indent the document, as one edit the reader can undo, and keep the setting. */
  const handleConvertIndent = useCallback((kind: IndentSetting["kind"]) => {
    const editor = editorRef.current;
    if (!editor) return;
    const from = editor.getIndent();
    const to: IndentSetting = { kind, size: from.size };
    const text = editor.getValue();
    const converted = convertIndentation(text, from, to);
    // The text first, the setting second: the file's bytes move to the shape the
    // setting names, and the model is left agreeing with the words on screen.
    if (converted !== text) editor.replaceDocument(converted);
    onIndentChange?.(to);
  }, [onIndentChange]);

  const handleTrimTrailing = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const text = editor.getValue();
    const trimmed = trimTrailingWhitespace(text);
    if (trimmed !== text) editor.replaceDocument(trimmed);
  }, []);

  /**
   * Jump to the line a search result named.
   *
   * The request is honoured in every view that can show the line:
   *
   * - **source** — the row is scrolled to the middle and flashed, so the eye finds
   *   the line the panel named.
   * - **edit** — Monaco reveals the line, puts the caret on it and flashes it.
   * - **preview** — the rendered document has no lines, so the viewer goes to
   *   source first: a reader who clicked line 1284 asked for a line, and the
   *   preview cannot show one. (The outline's own jump stays in the preview, where
   *   a heading *is* an element.)
   * - **diff** — a line of the file is not a row of a diff. The file opens and the
   *   reader switches, which is the honest outcome and not a silent miss.
   *
   * The token is the asking, so the same result pressed twice jumps twice, even
   * when the tab already carries that line. A large file is read in chunks, so a
   * line past the loaded text asks for the rest once and lands when it arrives.
   */
  const revealDoneRef = useRef<number | null>(null);
  const revealChunkRef = useRef<number | null>(null);
  const revealFlashRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (revealFlashRef.current !== null) window.clearTimeout(revealFlashRef.current);
  }, []);
  useEffect(() => {
    if (!revealLine || revealLine < 1 || loading || data === null) return;
    const request = revealToken ?? revealLine;
    if (revealDoneRef.current === request) return;
    // Monaco owns its own jump. The editor is created after this effect's first frame, and
    // the widget's own reveal effect is the one gated on `ready`; firing the imperative
    // handle from a frame the editor does not exist in spent the request and left the file
    // open at its top — the search result that "just opens the file".
    if (effectiveDisplayMode === "edit") return;
    if (effectiveDisplayMode === "preview") {
      // A line jump needs a view with line rows, and the read view is switched off: the
      // jump moves to the buffer, whose editor reveals its own line (the early return
      // above is Monaco's own jump), or to this file's next offered view.
      updateDisplayMode(canEdit ? "edit" : fallbackDisplayMode);
      return;
    }
    if (effectiveDisplayMode === "diff") return;
    if (data.truncated && revealLine > data.content.split("\n").length) {
      if (revealChunkRef.current === request) return;
      revealChunkRef.current = request;
      void fetchContent(filePath, { offset: data.nextOffset, reason: "page" });
      return;
    }
    const line = revealLine;
    let frame = 0;
    let attempt = 0;
    const apply = () => {
      const node = contentRef.current?.querySelector<HTMLElement>(`[data-line-number="${line}"]`);
      const box = node?.getBoundingClientRect();
      if (!node || !box || box.height === 0 || box.width === 0) {
        // The row is not in the DOM yet, or it has no box because the panel is still
        // opening. A panel with no width has no scroll position to move to: the jump
        // lands nowhere and stays there. Ask again on the next frames, and spend the
        // request only once the row was really reached — a jump that gave up silently is
        // the report that clicking a result opened the file and went nowhere.
        if (attempt++ < REVEAL_RETRY_FRAMES) frame = window.requestAnimationFrame(apply);
        return;
      }
      revealDoneRef.current = request;
      node.scrollIntoView({ block: "center", behavior: "smooth" });
      node.classList.add("is-revealed");
      if (revealFlashRef.current !== null) window.clearTimeout(revealFlashRef.current);
      revealFlashRef.current = window.setTimeout(() => {
        node.classList.remove("is-revealed");
        revealFlashRef.current = null;
      }, REVEAL_FLASH_MS);
    };
    frame = window.requestAnimationFrame(apply);
    return () => window.cancelAnimationFrame(frame);
  }, [revealLine, revealToken, loading, data, effectiveDisplayMode, filePath, fetchContent, updateDisplayMode, canEdit, fallbackDisplayMode]);
  // Prism colours the top of the document and the plain rows carry the rest, so a
  // 5946-line file is not one flat colour because it is long. `lib/source-highlight-window.ts`
  // is the number and the reason for it; the notice under the code is the promise.
  const sourceWindow = sourceHighlightWindow(sourceLines.length);
  const sourceHighlightCapped = sourceWindow.capped
    && !(effectiveDisplayMode === "diff" && hasDiff)
    && !(effectiveDisplayMode === "preview" && hasPreview);
  const sourceHighlightContent = sourceHighlightCapped
    ? sourceLines.slice(0, sourceWindow.highlightedLines).join("\n")
    : viewerContent;
  // react-syntax-highlighter rebuilds every token element on each render, which
  // costs hundreds of milliseconds on large files. Cache the rendered trees so
  // unrelated re-renders (panel open/close, selection changes) reuse them as-is.
  // Markdown reads through its own sheet: Prism's markdown grammar aliases a
  // heading to `title`/`bold`/`important` and inline code to `keyword`, so a
  // sheet built for code roles paints a document as code — an emphasis in the
  // string green, a code span in the keyword orange — while the preview shows the
  // palette's headings and code chips. One language, two moods.
  const sourceTheme = language === "markdown" ? markdownCodeTheme : calmCodeTheme;
  const highlightedSource = useMemo(
    () => (
      <SyntaxHighlighter
        className={wrapLines ? "file-source-view is-wrapped" : "file-source-view"}
        language={language === "text" ? "plaintext" : language}
        style={sourceTheme}
        showLineNumbers
        lineNumberStyle={wrapLines ? FILE_LINE_NUMBER_STYLE : FILE_PINNED_LINE_NUMBER_STYLE}
        customStyle={{
          margin: 0,
          padding: 0,
          border: 0,
          background: "var(--bg)",
          ...FILE_CODE_STYLE,
          width: wrapLines ? "100%" : "max-content",
          minWidth: "100%",
          minHeight: "100%",
          overflow: "visible",
        }}
        codeTagProps={{
          style: {
            fontFamily: "var(--font-mono)",
            overflowWrap: wrapLines ? "anywhere" : "normal",
          },
        }}
        renderer={(rendererProps) => (
          <SourceCodeRenderer {...rendererProps} wrapLines={wrapLines} />
        )}
        wrapLongLines={wrapLines}
      >
        {sourceHighlightContent}
      </SyntaxHighlighter>
    ),
    [language, sourceHighlightContent, wrapLines, sourceTheme],
  );
  // The rows under the coloured window: the plain renderer the pane already had,
  // numbered from the first line Prism did not reach.
  const lightweightSourceLines = useMemo(
    () => sourceHighlightCapped ? sourceLines.slice(sourceWindow.highlightedLines).map((line, index) => {
      const lineNumber = sourceWindow.highlightedLines + index + 1;
      return (
        <span
          className="file-source-line"
          data-line-number={lineNumber}
          key={`source-line-${lineNumber}`}
          style={{ display: "flex", minWidth: "100%" }}
        >
          <span aria-hidden="true" style={FILE_LINE_NUMBER_STYLE}>
            {lineNumber}
          </span>
          <span
            className="file-source-line-content"
            style={{
              flex: "1 1 auto",
              minWidth: 0,
              overflowWrap: wrapLines ? "anywhere" : "normal",
              whiteSpace: wrapLines ? "pre-wrap" : "pre",
            }}
          >
            {line}
          </span>
        </span>
      );
    }) : null,
    [sourceLines, sourceHighlightCapped, sourceWindow.highlightedLines, wrapLines],
  );

  useEffect(() => {
    const updateSelectedLineRange = () => {
      const root = contentRef.current;
      setSelectedLineRange((current) => {
        const next = onMentionLines && displayMode === "source" && root
          ? getSelectedSourceLineRange(root, window.getSelection())
          : null;
        // Skip no-op updates: selectionchange fires continuously while dragging,
        // and a fresh-but-equal range object would re-render the whole viewer.
        if (current === null && next === null) return current;
        if (current && next && current.startLine === next.startLine && current.endLine === next.endLine) return current;
        return next;
      });
    };

    updateSelectedLineRange();
    if (!onMentionLines || displayMode !== "source") return;

    document.addEventListener("selectionchange", updateSelectedLineRange);
    return () => document.removeEventListener("selectionchange", updateSelectedLineRange);
  }, [data?.content, displayMode, onMentionLines]);

  const mentionLineRange = useCallback((lineRange: SelectedLineRange | null) => {
    if (!onMentionLines || !lineRange) return;
    onMentionLines(
      getRelativeFilePath(filePath, cwd),
      lineRange.startLine,
      lineRange.endLine,
    );
  }, [cwd, filePath, onMentionLines]);

  useEffect(() => {
    if (!onMentionLines || displayMode !== "source") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.key.toLowerCase() !== "i" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;

      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;

      const root = contentRef.current;
      const lineRange = root ? getSelectedSourceLineRange(root, window.getSelection()) : null;
      if (!lineRange) return;

      event.preventDefault();
      mentionLineRange(lineRange);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [displayMode, mentionLineRange, onMentionLines]);

  useEffect(() => {
    if (!scrollRestorePendingRef.current || loading) return;
    if (error && !isDeletedDiff) return;
    if (requestedInitialDisplayMode === "diff" && !diffResolved) return;
    if (requestedInitialDisplayMode === "diff" && hasDiff && displayMode !== "diff") return;

    const content = contentRef.current;
    if (!content) return;

    content.scrollTop = viewerStateRef.current.scrollTop;
    content.scrollLeft = viewerStateRef.current.scrollLeft;
    scrollRestorePendingRef.current = false;
  }, [
    data?.content,
    displayMode,
    error,
    diffResolved,
    hasDiff,
    isDeletedDiff,
    loading,
    requestedInitialDisplayMode,
  ]);

  // What the preview's renderers ask the app for: the folder the document is
  // in, the session it came from, the way to open a linked file. Memoised, so the
  // context's value — and with it the renderers' identity — holds still across
  // the panel's ticks: a new object each render re-renders the document, and a
  // new *component type* replaces it, which is what makes an image reload and a
  // reader's scroll jump. It is a hook, so it sits above the early returns.
  // AppShell supplies onOpenFile through an inline closure. Keep the renderer scope
  // stable across unrelated shell renders while always dispatching through the latest
  // callback, otherwise ReactMarkdown reparses and remounts the entire document.
  const onOpenFileRef = useRef(onOpenFile);
  useEffect(() => {
    onOpenFileRef.current = onOpenFile;
  }, [onOpenFile]);
  const stableOnOpenFile = useCallback(
    (path: string, page?: number) => onOpenFileRef.current?.(path, page),
    [],
  );
  const hasOpenFileHandler = typeof onOpenFile === "function";
  const markdownPreviewScope = useMemo<MarkdownPreviewScope>(
    () => ({ cwd: cwd ?? null, markdownDirectory: getFileDirectory(filePath), sourceSessionId, onOpenFile: hasOpenFileHandler ? stableOnOpenFile : undefined, deferCodeHighlight: deferMarkdownCodeHighlight }),
    [cwd, filePath, sourceSessionId, stableOnOpenFile, hasOpenFileHandler, deferMarkdownCodeHighlight],
  );
  // Preserve the parsed ReactMarkdown tree across unrelated viewer updates such as
  // TOC folding, save status and scroll-state reports.
  const markdownPreviewContent = useMemo(() => {
    if (!shouldRenderMarkdownPreview) return null;
    return (
      <MarkdownPreviewScopeContext.Provider value={markdownPreviewScope}>
        <div
          className="markdown-body markdown-file-preview"
          style={{ padding: "24px 32px" }}
        >
          {frontmatter?.data && <FrontmatterCard data={frontmatter.data} />}
          <ReactMarkdown
            remarkPlugins={markdownPreviewRemarkPlugins}
            rehypePlugins={markdownPreviewRehypePlugins}
            urlTransform={markdownPreviewScope.onOpenFile ? markdownUrlTransform : undefined}
            components={MARKDOWN_PREVIEW_COMPONENTS}
          >
            {markdownPreview}
          </ReactMarkdown>
        </div>
      </MarkdownPreviewScopeContext.Provider>
    );
  }, [
    shouldRenderMarkdownPreview,
    markdownPreviewScope,
    frontmatter,
    markdownPreview,
  ]);

  // The editor's own state, and the shell's command channel, are read here — above
  // the loading, error and empty returns below. A hook under a `return` is a hook the
  // first render never calls, and the render after that one is a changed hook order:
  // React throws, and the blank panel that follows points at nothing. The viewer's
  // first render is the loading card, so this is not a corner case — it is the opening
  // of every file.

  /**
   * One Markdown command, run in this document's editor.
   *
   * The menu is a control in the file's header, next to the outline's toggle, and
   * the editor is ours: the row goes through the editor handle, so the change lands
   * in the editor's own undo stack and the caret stays where the command put it.
   * The handle is read at the moment of the row, so a row runs in the editor that is
   * on screen and in nobody else's.
   *
   * The gate is the view's state, not the command's: a Markdown buffer that is in
   * the preview, in a diff, or not editable at all gets no button, because running a
   * row there would write into a document the reader is not editing.
   */
  const runMarkdownInEditor = useCallback((id: string) => {
    const notice = editorRef.current?.runCommand(id);
    if (!notice) return;
    // The command's own words, in the app's voice. Every one of them is a
    // refusal and a way in (a link needs a URL on the clipboard, a table of
    // contents has to be created before it can be updated), so the sentence
    // must be said; it is the strip above the editor that is gone.
    appNotify.warning({ message: t(notice) });
    // `t` is a dependency: a row's refusal is said in the language the reader reads
    // in, and a row wired before a language change would answer in the language the
    // app left.
  }, [t]);
  const markdownMenuShown = isMarkdown && canEdit && effectiveDisplayMode === "edit";

  /**
   * The header row's two status shapes, named once.
   *
   * `saveNews` is the row with a decision in it — a file that moved on disk, a write the
   * server refused — and it is the one the reader has to act on, so it owns the row when
   * it has something to say. `bufferNews` is the row that carries the buffer's own
   * controls (the scratch buffer's Save As, the Save chip's row when auto save is off).
   * A read that failed joins whichever of the two is on the row, and takes the row only
   * when neither has anything more urgent to say.
   */
  const saveNews = (effectiveDisplayMode === "edit" || diffEditable)
    && (externalChange || saveState === "conflict" || saveState === "error");
  const bufferNews = (effectiveDisplayMode === "edit" || diffEditable) && (untitled || !autoSaveOn);

  /**
   * The row's sentence about a read of this document that failed, and the one gesture
   * that answers it.
   *
   * Rendered inside the row's status span, in every shape that span takes (the Save
   * chip's row, the conflict row, the row of a file with nothing else to say), so the
   * sentence is said whichever controls are on the row. It is never a card: a card
   * replaces the tree, and the tree is the surface the reader is typing into.
   */
  const readFailureNotice = readFailure === null ? null : (
    <>
      <span className="file-editor-status-text">
        {t("files.editorReadFailed", { message: readFailure })}
      </span>
      <button
        type="button"
        className="file-viewer-mode-button"
        // The read, asked for again. Not the conflict row's Reload: that one hands the
        // buffer to the disk, and this failure says nothing about the reader's words.
        onClick={() => void fetchContent(filePath, { reason: "reload" })}
      >
        {t("files.editorReload")}
      </button>
    </>
  );

  /**
   * The row's sentence about a "Git blame" press that opened no page, with the one
   * gesture that answers it (dismiss). It rides the same status span as the read's
   * failure: the press was made in Monaco's menu, and this is the row the reader is
   * looking at when the browser tab does not appear.
   */
  const blameNoticeNode = blameNotice === null ? null : (
    <>
      <span className="file-editor-status-text">{blameNotice}</span>
      <button
        type="button"
        className="file-viewer-mode-button"
        onClick={() => setBlameNotice(null)}
        title={t("files.dismissError")}
      >
        {t("files.dismissError")}
      </button>
    </>
  );

  /**
   * The two cards below replace the viewer's whole tree — and that tree owns the
   * Monaco surface the reader types in: its textarea, its caret, its undo stack. They
   * are therefore for a document with **nothing on screen yet**.
   *
   * Once the bytes are showing, the tree is the document's home, and a card put in its
   * place is a typing surface taken away: every key pressed while the card is up is
   * typed into the page, never into the model, and auto save then writes the file
   * without those characters. That is the mechanism behind "typing quickly loses
   * characters, and only with auto save on": auto save's confirmation read is the read
   * in the middle of typing, and its failure — the route's 500, a dev server that
   * restarted, a connection pool the page's long-lived streams already hold — used to
   * be the document's `error`, and the card. The first paint keeps its cards; a
   * failure after that is said in the header's row, where the bytes and the caret stay.
   */
  /**
   * A tab opened as a diff carries its own answer: the pair for Monaco, or the patch,
   * and for a refusal the reason. **The file's bytes are not part of it**, so the pane
   * must neither wait for the content read nor fall back to the file while the diff
   * request is out.
   *
   * The shape this replaces did both. `hasDiff` is false until `/api/git/diff` lands,
   * the diff branch below is `effectiveDisplayMode === "diff" && hasDiff`, and the
   * `firstPaint` gate demanded `data` — so a click on `app/native-theme.css` in the
   * Git panel's Commit tab (807 KB, 24,000 lines) answered by painting the whole
   * Source/editor tree: ten seconds of a view nobody asked for, and only then the
   * diff. Expected behaviour, same row: the diff, directly.
   *
   * "Resolved and empty" is not this card: the effect above hands the tab to the
   * source view, a refusal names itself, and a comparison says which of its five
   * answers it is — each of those renders, and none of them waits.
   */
  const wantsDiff = effectiveDisplayMode === "diff" && !isDeletedDiff;
  const diffHasAnAnswer = hasDiff
    || gitDiffDenial !== null
    || compareFailed
    || compareIdentical;
  const firstPaint = !data && !isDeletedDiff && !(wantsDiff && diffHasAnAnswer);
  if ((loading && firstPaint) || (wantsDiff && !diffHasAnAnswer && (diffLoading || !diffResolved))) {
    return (
      <div className="file-viewer-loading">
        {t("i18n.loading")}
      </div>
    );
  }

  if (error && firstPaint) {
    return (
      <div className="file-viewer-loading is-error">
        {describeFileError(error, t)}
      </div>
    );
  }

  if (firstPaint) return null;

  const content = viewerContent;
  /**
   * The bytes the editor is being shown, named. The document, then the read that
   * produced them (its counter, and the version and modification time it reported).
   *
   * Typing is not in this name, and that is the point: the editor's model is the
   * document while the reader types, and a render whose source is the one the editor
   * already applied is an older snapshot of its own words, not the file. Every real
   * document change moves the name — the first read, a watcher's change, a Reload, a
   * tab's document — because every one of them is a read. `lib/editor/document-sync.ts`
   * is the rule, and `contentSourceSeq` is the parent's half of it.
   */
  const contentSource = `${documentId}|${untitled ? "untitled" : "file"}|${contentSourceSeq}|${data?.version ?? ""}|${data?.mtimeMs ?? 0}`;
  // `displayModes` — the views the header's File Mode menu draws, with the switched-off
  // read view taken out — is computed above `effectiveDisplayMode`, where the mode and
  // its fallback are decided from the same list.
  return (
    <div
      ref={viewerRowRef}
      className="file-viewer-shell"
      style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", position: "relative" }}
    >
      {/* One row, and the theme sheet owns how it looks. The row used to carry an
          inline style — 5px of padding, its own border, its own ink — which fought the
          sheet's one-line height and clipped the 28px controls it contains. */}
      <div className="file-viewer-toolbar">
        {/* The watcher's dot leads the row, before the file's name: whether the file is
            live on disk is the first thing the header says. It used to ride with the
            view's switches in the trailing cluster, where it read as one of them. */}
        {!isDeletedDiff && !untitled && (
          <span
            title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
            aria-label={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
            className="file-viewer-live-indicator"
            style={{
              background: watching ? "var(--success)" : "var(--border)",
              boxShadow: watching ? "0 0 4px var(--success)" : "none",
            }}
          />
        )}
        <span className="file-viewer-path" style={{ fontFamily: "var(--font-mono)" }} title={untitled ? (pathNote ?? t("files.untitledTitle")) : filePath}>
          {untitled ? (
            <>
              <span className="file-viewer-path-name">{untitledName ?? t("files.untitledTab", { index: 1 })}</span>
              {pathNote ? <span className="file-viewer-path-dir">{pathNote}</span> : null}
            </>
          ) : (() => {
            const parts = getPathNameAndDir(filePath);
            return (
              <>
                <span className="file-viewer-path-name">{parts.name}</span>
                {parts.dir ? <span className="file-viewer-path-dir">{parts.dir}</span> : null}
              </>
            );
          })()}
        </span>

        {/* The file's size, its line count and its language are not in this row. They
            were `markdown · 81 lines · 3.5 KB`, a caption that took the row's width to
            say things nobody reads while trying to find a file: the language is a
            choice the row now carries as a control, and a line count and a byte count
            are news to nobody in the header of the file they are already looking at.
            What the truncated name cannot show — the full path — is on its tooltip. */}
        <div className="file-viewer-controls">
          {/* The file's **Save chip**, at the row's leading edge, before the Markdown
              commands. It exists only while the reader has the app's auto save switched
              off (Settings › Editor › General): there the buffer changes and stays
              changed until a hand writes it, so the row carries the writing. With auto
              save on, nothing needs pressing and no control is drawn. One icon on the
              row's square-chip family, the word kept as its tooltip and accessible name;
              it presses the same route as Command-S. The editable **Diff** pane owns the
              same buffer, so the chip is drawn there too — the row writes the document the
              pane is showing, whichever of the two surfaces the words were typed into. */}
          {(effectiveDisplayMode === "edit" || diffEditable) && !untitled && !autoSaveOn ? (
            <button
              type="button"
              className="file-viewer-icon-button file-viewer-save-button"
              onClick={() => void saveDraft()}
              title={t("files.save")}
              aria-label={t("files.save")}
            >
              <FileSaveIcon />
              {/* No word painted: the button's `aria-label` and `title` carry it, the way
                  the row's other icon chips are named. */}
            </button>
          ) : null}
          {/* The scratch buffer's saver, the same icon chip in the same place.
              It used to be a word — `Save As…` — painted in the row's status span, the
              one place the row spends on news the reader has to act on; a permanent
              control wearing a sentence's shape made the row look like a complaint, and
              it ate the width a path's name needs. Here it is the row's saver chip: the
              glyph is the gesture, and the words stay unpainted in its `title` and
              `aria-label`, where they still say which gesture this is — a buffer with no
              name picks a place, so it says `Save As…`; a scratch document the shell can
              already write (the file the browser picked, with its handle) writes where it
              lies, so the shell's `saveLabelKey` says `Save`. A control labelled Save that
              opens a panel teaches the reader not to press it, so the word decides itself.
              A pathless buffer's write is never automatic, so this chip is not gated by the
              auto save switch the way a file with a path's is. */}
          {(effectiveDisplayMode === "edit" || diffEditable) && untitled ? (
            <button
              type="button"
              className="file-viewer-icon-button file-viewer-save-button"
              onClick={() => void (onWriteDocument ? saveDraft() : saveUntitled())}
              title={t(saveLabelKey ?? "files.saveAs")}
              aria-label={t(saveLabelKey ?? "files.saveAs")}
            >
              <FileSaveIcon />
            </button>
          ) : null}
          {/* The Markdown commands, in one icon-only button, at the row's leading
              edge and away from the view's cluster, for as long as this header belongs
              to a Markdown buffer the editor owns. It used to be a strip of fifteen
              buttons above the editor (it cost
              the document a line), then a button in the panel's strip — a row shared
              with the Git view and the terminals, and the panel's strip lit a tab while
              this row names a buffer. The rows edit this document, so the control lives
              in this document's header. */}
          {markdownMenuShown ? (
            <MarkdownMenuButton
              className="file-viewer-markdown-menu"
              run={runMarkdownInEditor}
            />
          ) : null}
          {/* The editor's state, in the toolbar's own row. The dedicated
              "Unsaved changes" row is gone: the editor saves a second after the
              typing stops, so there is no Save button to press — and the Revert
              button left with it, because reverting an edit the buffer had already
              queued undid typing the reader had not looked at yet. The tab's dot is
              the unsaved mark. What stays in reach is the decision that has no safe
              default: a file that changed under us. */}
          {bufferNews || (readFailure !== null && !saveNews) || blameNotice !== null ? (
            <span className={`file-editor-status${readFailure !== null || blameNotice !== null ? " is-error" : ""}`} role="status" aria-live="polite">
              {/* The buffer's own words — "Saving…", "Saved" — are gone from the row. It
                  saves itself, so the sentence reports a machine doing its job in a
                  place the reader watches for a problem; the tab's dot is the unsaved
                  mark, and the row is left for the states with no safe default. */}
              {saveState === "error" ? (
                <span className="file-editor-status-text">
                  {t("files.saveFailed", { message: saveMessage ?? "" })}
                </span>
              ) : null}
              {/* The scratch buffer's saver is not on this row: it is the row's own icon
                  chip at the leading edge, beside the Save chip a file with a path wears.
                  What is left here is the news — a write the server refused, a read that
                  failed, a blame that took too long. */}
              {readFailureNotice}
              {blameNoticeNode}
            </span>
          ) : saveNews ? (
            <span
              className={`file-editor-status${saveState === "conflict" || saveState === "error" ? " is-error" : ""}`}
              role="status"
              aria-live="polite"
            >
              {/* Only the states the reader can act on are spoken: a file that moved on
                  disk, a write that failed, a buffer that is not the file's. "Saving"
                  and "Saved" were the row's whole content most of the time, and they
                  asked for nothing. */}
              <span className="file-editor-status-text">
                {saveState === "conflict"
                  ? t("files.editorConflict")
                  : saveState === "error"
                    ? t("files.editorSaveFailed", { message: saveMessage ?? "" })
                    : t("files.editorExternalChange")}
              </span>
              {externalChange && !dirty ? (
                <button type="button" className="file-viewer-mode-button" onClick={reloadDraft}>
                  {t("files.editorReload")}
                </button>
              ) : null}
              {saveState === "conflict" ? (
                <>
                  <button type="button" className="file-viewer-mode-button" onClick={reloadDraft}>
                    {t("files.editorReload")}
                  </button>
                  <button
                    type="button"
                    className="file-viewer-mode-button is-danger"
                    onClick={() => void saveDraft({ overwrite: true })}
                  >
                    {t("files.editorOverwrite")}
                  </button>
                </>
              ) : null}
              {/* The read's failure is said on this row too: a file that moved on disk
                  and a read that could not be made are two pieces of news, and the
                  reader has to be able to act on both. */}
              {readFailureNotice}
              {blameNoticeNode}
            </span>
          ) : null}
          {/* The diff's layout (Split / Unified) is not this row's news: it is the app's
              one display mode for every diff, and the control that owns it is Settings —
              a row of this file's header changing every other diff in the app was a
              control whose reach the row never showed. The strip's four tabs are the row's
              own choice, so they are the row's controls. */}
          {/* A file the agent changed and the working tree also changed: both
              records exist, so the diff view says which one it shows and swaps.
              The row names the record the press **takes you to**, so it reads
              straight from a buffer with unsaved edits too: that press is the
              named choice of the repository over the reader's own words. */}
          {effectiveDisplayMode === "diff" && hasSessionDiff && hasGitDiff && (
            <button
              type="button"
              className="file-viewer-mode-button"
              onClick={() => setPreferGitDiff((value) => !value)}
              title={t(diffPaneSource === "git" ? "files.diffSwitchToSession" : "files.diffSwitchToGit")}
            >
              {t(diffPaneSource === "git" ? "files.diffSwitchToSession" : "files.diffSwitchToGit")}
            </button>
          )}

          {/* The document's own two settings, ahead of the view's cluster and its
              Download: what it is written in, and how it indents. Both belong to this
              tab, and both take
              effect on the document on screen — the choice is kept on the tab, so the
              next tab is not wearing this file's language, and the file's bytes are
              untouched until a "Convert" row is asked for them. */}
          {effectiveDisplayMode === "edit" && canEdit ? (
            <LanguageMenuButton
              languages={languageOptions?.length
                ? languageOptions
                : [{ id: activeLanguage, label: languageLabelOf(activeLanguage, languageOptions) }]}
              loading={languageOptions === null}
              onOpen={loadLanguageOptions}
              current={activeLanguage}
              onSelect={(language) => onLanguageChange?.(language)}
              title={t("editor.languageMode", { name: languageLabelOf(activeLanguage, languageOptions) })}
            />
          ) : null}
          {effectiveDisplayMode === "edit" && canEdit ? (
            <IndentMenuButton
              current={indentOverride ?? null}
              detected={detectedIndent}
              onIndentChange={(setting) => onIndentChange?.(setting)}
              onDetectIndent={() => onIndentChange?.(null)}
              onConvert={handleConvertIndent}
              onTrimTrailing={handleTrimTrailing}
              title={indentMenuTitle(t, indentOverride ?? null, detectedIndent)}
            />
          ) : null}
          <div className="file-viewer-actions">
            {isHtml && effectiveDisplayMode === "preview" && htmlHasScripts && (
              <button
                type="button"
                onClick={() => setHtmlScriptsEnabled((enabled) => !enabled)}
                title={t(htmlScriptsEnabled ? "files.htmlScriptsOnTitle" : "files.htmlScriptsOffTitle")}
                aria-pressed={htmlScriptsEnabled}
                className="file-viewer-mode-button"
                style={{
                  background: htmlScriptsEnabled ? "var(--bg-selected)" : "transparent",
                  color: htmlScriptsEnabled ? "var(--text)" : "var(--text-muted)",
                }}
              >
                {t("files.htmlRunScripts")}
              </button>
            )}
            {(onAtMention || onMentionLines) && (
              <button
                type="button"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  // Mention selected lines when a range is active (and line
                  // mention is wired up); otherwise fall back to a whole-file
                  // @mention. Same button, behavior follows the selection.
                  if (selectedLineRange && onMentionLines) {
                    mentionLineRange(selectedLineRange);
                  } else {
                    onAtMention?.(getRelativeFilePath(filePath, cwd), false);
                  }
                }}
                title={
                  selectedLineRange && onMentionLines
                    ? `${t("i18n.mentionSelectedLines")} (L${selectedLineRange.startLine}${selectedLineRange.startLine !== selectedLineRange.endLine ? `-L${selectedLineRange.endLine}` : ""})`
                    : t("files.insertPath")
                }
                aria-label={t("files.mention")}
                disabled={!onAtMention && !onMentionLines}
                className="file-viewer-icon-button"
              >
                <MentionIcon size={14} />
              </button>
            )}
            {/* Word wrap is the view's switch for any text the tab shows, not the read
                view's: the editor honours it too (`CodeEditor`'s `wordWrap`), and a long
                line in a narrow panel is the same problem while typing as while reading. */}
            {(effectiveDisplayMode === "source" || effectiveDisplayMode === "edit") && !isBinary && (
              <>
                <button
                  type="button"
                  onClick={toggleWrapLines}
                  title={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-label={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-pressed={wrapLines}
                  className="file-viewer-icon-button file-viewer-wrap-toggle"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
                    <path d="m16 16-2 2 2 2" />
                    <path d="M3 18h7" />
                  </svg>
                </button>
              </>
            )}
          </div>
          {/* The outline's way in, in the row's trailing cluster with the other
              switches over this text: a Markdown file has sections, and a reader wants
              to jump between them. */}
          {isMarkdown && effectiveDisplayMode !== "diff" ? (
            <button
              type="button"
              className={`file-viewer-mode-button file-viewer-toc-toggle${tocOpen ? " is-active" : ""}`}
              onClick={toggleTocOpen}
              aria-pressed={tocOpen}
              aria-controls="file-toc"
              title={t("files.tocToggle")}
              aria-label={t("files.tocToggle")}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 5v14" />
                <path d="M8 6h12" />
                <path d="M11 12h9" />
                <path d="M11 18h9" />
              </svg>
            </button>
          ) : null}
          {/* The view is the row's last thing, and the cluster it picks between sits
              directly in front of it: the watcher's dot, the mention, the wrap, the
              outline — every control that answers for the text on screen, read left to
              right in the order the views are asked about. Taking the file out of
              the app is not one of those: the tree's row menu carries Download, a binary
              file's own view carries its button, and the preview views carry theirs, so the
              header row asks about the view and nothing else. The document's own menus (the
              Markdown commands, the language, the indent) stay ahead of the cluster, because
              they change the file and not the view.

              The four views are **one button** (2026-12, by request): the current view's glyph
              and a caret, at the row's rightmost spot and wearing no plate, with no word painted
              — `File Mode` is its accessible name and the tooltip says "File view mode". The
              strip of four tabs took ~120px of a row that spends it
              better on the controls in front of it, and four filled boxes read as four
              controls. The list under the button holds the views this file has, and picking a
              row moves the button's glyph to that view. */}
          {displayModes.length > 1 && (
            <div ref={modeStripRef} className="file-viewer-mode-switch">
              <FileViewModeMenu
                modes={displayModes.map((mode) => ({
                  mode: DISPLAY_MODE_GLYPHS[mode],
                  label: t(DISPLAY_MODE_LABEL_KEYS[mode]),
                  title: mode === "diff"
                    ? t(diffPaneSource === "session"
                      ? "files.diffFromSessionTitle"
                      : diffPaneSource === "buffer" ? "files.diffFromBufferTitle" : "i18n.compareHead")
                    : t(DISPLAY_MODE_LABEL_KEYS[mode]),
                }))}
                current={DISPLAY_MODE_GLYPHS[effectiveDisplayMode]}
                // A row of this menu is the reader's own choice: it is the one gesture
                // whose view the tab's record carries as a pick.
                onSelect={(mode) => updateDisplayMode(mode, { picked: true })}
                // Opening the list asks what this file has **now**: the diff answers are
                // what makes the `Diff` row exist, and a fresh read of them is the whole
                // point of the click.
                onOpen={refreshDiff}
                label={t("files.fileMode")}
                title={t("i18n.fileViewMode")}
              />
            </div>
          )}
        </div>
      </div>

      {/* The save bar. The buffer's state is stated in words, with the two
          actions it calls for: save, and take the disk's version. A change the
          watcher reports while the buffer is dirty is offered, never applied. */}
      {/* The editor's state and its actions live in the toolbar above: the buffer
          saves itself, and the row that used to stand here asked for a decision
          there is no reason to make. */}

      {/* The document and its outline sit side by side. The outline is a column
          that takes its width from the panel, never a sheet laid over the text:
          a reader with the outline open reads the same lines they read without
          it, and the panel's own expand button opens and closes it. */}
      <div className="file-viewer-body">
      {/* Content area */}
      <div
        ref={contentRef}
        className="file-viewer-content"
        onScroll={(event) => {
          viewerStateRef.current.scrollTop = event.currentTarget.scrollTop;
          viewerStateRef.current.scrollLeft = event.currentTarget.scrollLeft;
          reportViewerState(300);
        }}
        style={{ flex: 1, overflow: "auto", background: "var(--bg)" }}
      >
        {effectiveDisplayMode === "preview" && !previewEnabled ? (
          <div className="file-viewer-preview-deferred" data-preview-deferred="true" aria-hidden="true" />
        ) : effectiveDisplayMode === "edit" ? (
          <div className="file-editor-host">
            {/* The Markdown commands live in the file header's menu
                (`components/MarkdownMenuButton.tsx`), and this surface carries no
                row of its own. What a command has to say about a document it
                cannot do its work in — no table here, no list to renumber, a link
                that needs a URL on the clipboard — is said on the app's notice
                shelf, where the app says everything else. A strip above the editor
                took a line of the document away for a sentence about a change the
                reader had already seen. */}
            <CodeEditor
              ref={editorRef}
              filePath={filePath}
              // The right-click menu's "Git Blame": this file's page on GitHub. The editor
              // owns no repository, so the viewer answers for the file and reports the
              // refusal on its own status row.
              onGitBlame={handleGitBlame}
              // A search result, a blame jump, an outline row: the line the reader asked
              // for. The widget's own effect is gated on the editor being created, so the
              // jump survives a panel that opens around it; the token is the asking, so
              // the same line pressed twice moves the caret twice.
              revealLine={revealLine}
              revealToken={revealToken}
              // The document's identity, its language and its indentation: the model,
              // the syntax and the tab stop are keyed and set per document, so a tab
              // switch carries nobody's settings onto anybody else's file.
              documentKey={documentId}
              languageOverride={languageOverride}
              indent={indentOverride ?? null}
              value={draft ?? content}
              contentSource={contentSource}
              // The buffer the editor must show. While the file's read is in flight
              // `content` is the viewer's placeholder (""), not the file's text, and a
              // remount (a tab switch, a panel reopened, a dev-mode double mount) is
              // exactly when that placeholder is live. Writing it into the model blanked
              // the editor for as long as the read took — seconds on a dev server, whose
              // first read of a route pays the on-demand compile — and the blank buffer
              // typed over is the file's content lost on save.
              loading={loading && draft === null}
              // The header's wrap switch, in both directions. The read view wraps this
              // tab in CSS and the `Edit` tab wraps it through Monaco, so the boolean is
              // handed over as an answer, not as an opinion: Monaco gets "on" or "off"
              // and the record's `editor.wordWrap` cannot keep the text wrapped behind
              // a button that says it is off.
              wordWrap={wrapLines}
              onChange={(value) => {
                if (value === (draftRef.current ?? content)) return;
                setDraftAndDirty(value === content ? null : value);
              }}
              // The editor's own Ctrl+S lands here, and it is the gesture the reader
              // presses. Monaco answers the key, so a window-level listener never sees
              // it: the routing has to be in this callback. A document with a place of
              // its own — a path, or the handle the browser handed for the picked file —
              // is written by the machine, which auto-saves it too. A document the disk
              // does not know and cannot reach has no machine to save it, and the gesture
              // has to ask the shell for a place. A Save that answered nothing on a new
              // file — the report this pins — was `saveDraft()` declining an untitled
              // buffer in silence.
              onSave={() => void (untitled && !onWriteDocument ? saveUntitled() : saveDraft())}
            />
          </div>
        ) : effectiveDisplayMode === "diff" && compareFailed ? (
          <div className="file-diff-denied" role="status">
            <span className="file-diff-denied-title">{t(compareFailureKey)}</span>
            <span className="file-diff-denied-path">{compareLabel}</span>
          </div>
        ) : effectiveDisplayMode === "diff" && compareIdentical ? (
          <div className="file-diff-empty" role="status">{t("files.compareIdentical")}</div>
        ) : effectiveDisplayMode === "diff" && gitDiffDenial ? (
          <div className="file-diff-denied" role="status">
            <span className="file-diff-denied-title">{t(DIFF_DENIAL_KEYS[gitDiffDenial] ?? "files.diffDenied.unresolvable")}</span>
            <span className="file-diff-denied-path">{filePath}</span>
          </div>
        ) : effectiveDisplayMode === "diff" && hasDiff ? (
          <>
            {isCompareTab && (
              <div className="file-diff-source-note">{compareLabel}</div>
            )}
            {diffPaneSource === "session" && (
              <div className="file-diff-source-note">
                {t("files.diffFromSession", { count: sessionDiff?.changes ?? 0 })}
              </div>
            )}
            {diffPaneSource === "buffer" && (
              <div className="file-diff-source-note">
                {t("files.diffFromBuffer")}
              </div>
            )}
            {/* The one sentence the pane owes the reader before they type: the column on
                the right is not a picture of the change, it *is* the file, and a
                keystroke in it is a keystroke in the document. Named for the record it
                is read from — a buffer diff's own row already says the words are
                unsaved. */}
            {diffEditable && diffPaneSource !== "buffer" && (
              <div className="file-diff-source-note">
                {t(autoSaveOn ? "files.diffEditableAuto" : "files.diffEditableManual")}
              </div>
            )}
            {diffPane ? (
              <MonacoDiffView
                original={diffPane.original}
                modified={diffPaneModified}
                filePath={filePath}
                // A comparison is two files, and they need not be of the same
                // kind: `config.json` beside `schema.ts` is one pair and two
                // languages, and painting the right file in the left one's
                // tokenizer is a second file the reader cannot read.
                modifiedPath={compareWith}
                // The right column is the document: keystrokes go to the buffer, the
                // machine auto-saves them, and the editor's own Cmd/S+S writes them.
                editable={diffEditable}
                onModifiedChange={handleDiffEdit}
                onModifiedSave={() => void saveDraft()}
                onUndoRedoHandle={(handle) => {
                  diffUndoRedoRef.current = handle;
                }}
              />
            ) : (
              <DiffView patch={activeDiff?.patch ?? ""} />
            )}
          </>
        ) : isHtml && effectiveDisplayMode === "preview" ? (
          htmlScriptsEnabled && htmlHasScripts ? (
            <iframe
              key="html-preview-scripts"
              srcDoc={content}
              sandbox="allow-scripts"
              style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
              title={t("i18n.htmlPreview")}
            />
          ) : (
            <iframe
              key={htmlPreviewUrl}
              src={htmlPreviewUrl}
              sandbox="allow-same-origin"
              style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
              title={t("i18n.htmlPreview")}
            />
          )
        ) : isMarkdown && effectiveDisplayMode === "preview" ? (
          markdownPreviewContent
        ) : isDelimitedTable && effectiveDisplayMode === "preview" ? (
          <DelimitedTable
            content={viewerContent}
            filePath={filePath}
            complete={!data?.truncated}
            scrollRef={contentRef}
          />
        ) : isBinary ? (
          // Decoded bytes are noise; opening a file never downloads it on its own (#1401).
          <div className="file-viewer-binary">
            <span>{t("files.binaryNoPreview")}</span>
            <a
              href={getFileApiUrl(filePath, "download", sourceSessionId)}
              download={getFileName(filePath)}
              className="file-viewer-mode-button file-viewer-binary-download"
            >
              {t("files.download")}
            </a>
          </div>
        ) : sourceHighlightCapped ? (
          <>
            {highlightedSource}
            {/* Colour stops here, and the pane says so: a view that stops
                colouring in silence reads as a highlighter that is broken. */}
            <div className="file-source-highlight-note">
              {t("files.sourceHighlightStops", { lines: SOURCE_HIGHLIGHT_MAX_LINES })}
            </div>
            <div
              className="file-source-view is-lightweight"
              style={{
                width: wrapLines ? "100%" : "max-content",
                minWidth: "100%",
                minHeight: "100%",
                background: "var(--bg)",
                ...FILE_CODE_STYLE,
              }}
            >
              {lightweightSourceLines}
            </div>
          </>
        ) : (
          highlightedSource
        )}
      </div>

      {/* The outline, as a bar on the right of the file. The document keeps its
          width. The toolbar's button opens and closes the column; this bar's own
          corner folds its headings, which is the question a reader of a long
          document asks once the column is open. */}
      {isMarkdown && tocOpen ? (
        <>
          <div
            {...tocResizer.separatorProps}
            className={`panel-resize-handle file-toc-resize-handle${tocResizer.isResizing ? " is-resizing" : ""}`}
            data-resize-handle="file-toc"
            aria-controls="file-toc"
            title={`${t("layout.resizeToc")}: ${t("layout.resizeHint")}`}
          />
          <div
            className="file-toc"
            id="file-toc"
            ref={tocResizer.panelRef}
            style={{
              "--file-toc-width": `${tocResizer.width}px`,
              "--file-toc-min-width": `${tocMinWidth}px`,
              "--file-toc-cap": `${tocCapWidth}px`,
            } as CSSProperties}
            role="complementary"
            aria-label={t("files.tocToggle")}
          >
          <div className="file-toc-header">
            {/* Fold the outline's headings, not the outline: the column stays, and
                every heading that owns children folds under it, leaving the
                document's top-level rows. The outline's own open/closed switch is
                the toolbar's button at the other corner. The glyph is the one every
                editor uses for the pair: a chevron against the bar it folds to —
                down onto it, up off it. The old double chevron (`«` / `»`) read as
                the column's own open/close, which is not what this button does. */}
            <button
              type="button"
              className={`file-viewer-icon-button file-toc-fold-toggle${tocHeadingsCollapsed ? " is-active" : ""}`}
              onClick={toggleTocHeadings}
              aria-pressed={tocHeadingsCollapsed}
              disabled={tocFoldableKeys.size === 0}
              title={t(tocHeadingsCollapsed ? "files.tocExpandHeadings" : "files.tocCollapseHeadings")}
              aria-label={t(tocHeadingsCollapsed ? "files.tocExpandHeadings" : "files.tocCollapseHeadings")}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 19h14" />
                {tocHeadingsCollapsed ? (
                  /* Chevron off the bar: the fold is on, and this opens every subtree. */
                  <path d="m6 14 6-6 6 6" />
                ) : (
                  /* Chevron onto the bar: the outline is open, and this folds it. */
                  <path d="m6 8 6 6 6-6" />
                )}
              </svg>
            </button>
          </div>
          <div className="file-toc-list">
            {tocHeadings.length === 0 ? (
              <span className="file-toc-empty">{t("files.tocEmpty")}</span>
            ) : tocRows.map(({ heading, foldable, folded }, i) => (
              <button
                key={`${heading.line}-${i}`}
                type="button"
                className={`file-toc-row is-level-${Math.min(heading.level, 6)}${folded ? " is-folded" : ""}`}
                onClick={() => revealTocHeading(heading)}
                title={heading.title}
              >
                {/* The row's own fold. It is a span and not a nested button: the row
                    is a button, and HTML allows no button inside one. The click is
                    stopped so the disc folds the subtree instead of jumping to the
                    heading; a keyboard user reaches it with its own tab stop. */}
                <span
                  role={foldable ? "button" : undefined}
                  tabIndex={foldable ? 0 : undefined}
                  aria-label={foldable ? heading.title : undefined}
                  className={`file-toc-disc${foldable ? " is-foldable" : ""}${folded ? " is-folded" : ""}`}
                  onClick={foldable ? (event) => {
                    event.stopPropagation();
                    toggleTocHeading(heading.line);
                  } : undefined}
                  onKeyDown={foldable ? (event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    toggleTocHeading(heading.line);
                  } : undefined}
                >
                  {foldable ? (
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m9 6 6 6-6 6" />
                    </svg>
                  ) : null}
                </span>
                <span className="file-toc-mark" aria-hidden="true">{"#".repeat(heading.level)}</span>
                <span className="file-toc-text">{heading.title}</span>
              </button>
            ))}
          </div>
        </div>
        </>
      ) : null}
      </div>
    </div>
  );
}
