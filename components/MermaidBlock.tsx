"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { SyntaxHighlighter } from "@/lib/syntax-highlighting";
import { calmCodeTheme, markdownCodeTheme } from "@/lib/code-theme";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { isImeComposing } from "@/lib/ime";
import { chatScrollRoot, useNearViewport } from "@/hooks/useNearViewport";
import { CheckIcon, CopyIcon, WrapIcon } from "@/components/CodeBlockIcons";

interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
  defaultPreview?: boolean;
  /**
   * Scale the diagram to the width it is shown in (see `.mermaid-fit` in
   * native-theme.css). Mermaid sizes its SVG to `width: 100%` capped at the
   * diagram's natural width, so by default a narrow diagram stays small and a
   * wide one shrinks until its text is unreadable.
   */
  fit?: boolean;
  /** An artifact action shown beside the preview/source toggle. */
  headerAction?: ReactNode;
  /** The scroll container that controls when this diagram is rendered. */
  nearViewportRoot?: (element: Element) => Element | null;
}

// Without a readable viewBox the variable stays unset and the CSS falls back
// to the plain width: a 0px natural width would hide the diagram entirely.
function fitStyle(fit: boolean, svg: string): CSSProperties | undefined {
  const width = fit ? mermaidNaturalWidth(svg) : null;
  return width ? ({ "--mermaid-natural-width": `${width}px` } as CSSProperties) : undefined;
}

/** The natural width of a rendered Mermaid SVG, from its viewBox. */
export function mermaidNaturalWidth(svg: string): number | null {
  const match = /<svg\b[^>]*?\sviewBox="\s*-?[\d.]+[\s,]+-?[\d.]+[\s,]+([\d.]+)[\s,]+[\d.]+\s*"/i.exec(svg);
  const width = match ? Number(match[1]) : NaN;
  return Number.isFinite(width) && width > 0 ? width : null;
}

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

export function downloadMermaidSvg(svg: SVGSVGElement): void {
  // Mermaid's HTML serialization can leave void tags such as <br> unclosed.
  const xml = new XMLSerializer().serializeToString(svg);
  const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "mermaid-diagram.svg";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

type RenderState =
  | { key: string; status: "loading" }
  | { key: string; status: "error" }
  | { key: string; status: "ready"; svg: string };

/** Renders a diagram to an SVG string (strict security level); rejects on invalid input. */
export async function renderMermaidSvg(code: string, isDark: boolean): Promise<string> {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: isDark ? "dark" : "default",
  });

  const parsed = await mermaid.parse(code, { suppressErrors: true });
  if (!parsed) throw new Error("Invalid Mermaid diagram");

  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? `mermaid-${crypto.randomUUID()}`
      : `mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return (await mermaid.render(id, code)).svg;
}

export function MermaidBlock({ code, isStreaming, defaultPreview = false, fit = false, headerAction, nearViewportRoot }: MermaidBlockProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [showPreview, setShowPreview] = useState(defaultPreview);
  const [renderState, setRenderState] = useState<RenderState | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const previewRef = useRef<HTMLButtonElement>(null);
  const [previewZoom, setPreviewZoom] = useState(1);
  const currentKey = `${isDark ? "dark" : "light"}\n${code}`;
  const previewVisible = showPreview && !isStreaming;
  // The diagram is rendered for the band around the reader's viewport, and given back
  // when the reader is many screens away. A diagram costs three things at once: the
  // render is CPU (mermaid is the largest library the page can load, and it renders
  // through a temporary document inside `document.body`), the SVG is DOM (labels are
  // foreignObjects, so a 15-node graph is hundreds of nodes), and the SVG string is
  // kept in this component's state for as long as the message row is mounted.
  // Measured: 16 diagrams in one transcript held 49,793 DOM nodes (~2,560 per diagram,
  // most of them detached and reachable) against 8,832 for the same page with the
  // diagrams given back.
  //
  // The zoom dialog keeps its diagram: a diagram the reader has opened is in front of
  // them by definition, and releasing it under the dialog would empty the dialog.
  const { ref: blockRef, near } = useNearViewport({ root: nearViewportRoot ?? chatScrollRoot });
  const diagramWanted = previewVisible && (near || zoomOpen);

  const updatePreviewZoom = useCallback((delta: number) => {
    setPreviewZoom((zoom) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom + delta)));
  }, []);

  const resetPreviewZoom = useCallback(() => setPreviewZoom(1), []);

  useEffect(() => {
    if (previewVisible) setPreviewZoom(1);
  }, [previewVisible]);

  // Ctrl/⌘ + wheel zooms the diagram. React attaches wheel listeners as
  // passive, where preventDefault is ignored and the whole page zooms too.
  const previewMounted = previewVisible && !zoomOpen && renderState?.key === currentKey && renderState.status === "ready";
  useEffect(() => {
    const preview = previewRef.current;
    if (!previewMounted || !preview) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      updatePreviewZoom(event.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP);
    };
    preview.addEventListener("wheel", onWheel, { passive: false });
    return () => preview.removeEventListener("wheel", onWheel);
  }, [previewMounted, updatePreviewZoom]);

  useEffect(() => {
    if (!diagramWanted) return;

    let cancelled = false;
    setRenderState({ key: currentKey, status: "loading" });

    renderMermaidSvg(code, isDark).then((svg) => {
      if (!cancelled) setRenderState({ key: currentKey, status: "ready", svg });
    }).catch(() => {
      if (!cancelled) setRenderState({ key: currentKey, status: "error" });
    });

    return () => {
      cancelled = true;
    };
  }, [code, currentKey, isDark, diagramWanted]);

  // Off the band: give the diagram back. The string goes, the SVG goes with it, and the
  // render is redone when the reader comes back — by then they are 1200 px away.
  useEffect(() => {
    if (!diagramWanted) setRenderState(null);
  }, [diagramWanted]);

  const previewButton = useMemo(() => (
    <button
      type="button"
      onClick={() => setShowPreview((v) => !v)}
      disabled={isStreaming}
      title={isStreaming ? t("i18n.previewAfterStreaming") : (previewVisible ? t("i18n.showMermaidSource") : t("i18n.previewMermaid"))}
      className={["markdown-code-action", previewVisible ? "is-active" : ""].filter(Boolean).join(" ")}
    >
      {previewVisible ? t("i18n.source") : t("i18n.preview")}
    </button>
  ), [isStreaming, previewVisible, t]);

  if (!previewVisible) {
    return <CodeBlock code={code} lang="mermaid" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body = renderState?.key === currentKey && renderState.status === "error" ? (
      <div className="mermaid-block mermaid-block-error">{t("i18n.invalidMermaid")}</div>
    ) : renderState?.key !== currentKey || renderState.status !== "ready" ? (
      <div className="mermaid-block mermaid-block-loading" aria-label={t("i18n.renderingMermaid")} />
    ) : (
      <>
        {!zoomOpen && (
          <button
            ref={previewRef}
            type="button"
            className={`mermaid-block mermaid-preview-button${fit ? " mermaid-fit" : ""}`}
            style={{
              ...fitStyle(fit, renderState.svg),
              "--mermaid-preview-zoom": previewZoom,
            } as CSSProperties}
            title={t("i18n.openMermaidViewer")}
            aria-label={t("i18n.openMermaidViewer")}
            onClick={() => setZoomOpen(true)}
            onDoubleClick={(event) => {
              event.stopPropagation();
              resetPreviewZoom();
            }}
            onKeyDown={(event: ReactKeyboardEvent<HTMLButtonElement>) => {
              if (isImeComposing(event)) return;
              if (event.key === "+" || event.key === "=") {
                event.preventDefault();
                updatePreviewZoom(ZOOM_STEP);
              }
              if (event.key === "-" || event.key === "_") {
                event.preventDefault();
                updatePreviewZoom(-ZOOM_STEP);
              }
              if (event.key === "0") {
                event.preventDefault();
                resetPreviewZoom();
              }
            }}
            dangerouslySetInnerHTML={{ __html: renderState.svg }}
          />
        )}
        {zoomOpen && <MermaidZoomDialog svg={renderState.svg} onClose={() => setZoomOpen(false)} />}
      </>
    );

  return (
    <div className="markdown-code-block" ref={blockRef}>
      <div className="markdown-code-header">
        <span className="markdown-code-lang">mermaid</span>
        <div className="markdown-code-actions">
          {headerAction}
          {renderState?.key === currentKey && renderState.status === "ready" && (
            <button
              type="button"
              className="markdown-code-action"
              title={`${t("i18n.downloadFile")} (SVG)`}
              aria-label={`${t("i18n.downloadFile")} (SVG)`}
              onClick={() => {
                const svg = previewRef.current?.querySelector("svg");
                if (svg) downloadMermaidSvg(svg);
              }}
            >
              SVG
            </button>
          )}
          {previewButton}
        </div>
      </div>
      {body}
    </div>
  );
}

function MermaidZoomDialog({ svg, onClose }: { svg: string; onClose: () => void }) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="mermaid-zoom-dialog"
      aria-label={t("i18n.mermaidViewer")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="mermaid-zoom-layout">
        <div className="mermaid-zoom-toolbar">
          <span className="mermaid-zoom-title">{t("i18n.mermaidDiagram")}</span>
          <div className="mermaid-zoom-actions">
            <div className="mermaid-zoom-stepper">
              <button
                type="button"
                onClick={() => setZoom((value) => Math.max(ZOOM_MIN, value - ZOOM_STEP))}
                disabled={zoom <= ZOOM_MIN}
                title={t("i18n.zoomOut")}
                aria-label={t("i18n.zoomOut")}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="mermaid-zoom-value">{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                onClick={() => setZoom((value) => Math.min(ZOOM_MAX, value + ZOOM_STEP))}
                disabled={zoom >= ZOOM_MAX}
                title={t("i18n.zoomIn")}
                aria-label={t("i18n.zoomIn")}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={() => setZoom(1)}
              title={t("i18n.fitToWidth")}
              aria-label={t("i18n.fitToWidth")}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
              </svg>
            </button>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={onClose}
              title={t("i18n.close")}
              aria-label={t("i18n.close")}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
        <div
          className="mermaid-zoom-viewport"
          onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <div
            className="mermaid-zoom-canvas"
            style={{ width: `${zoom * 100}%` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>
    </dialog>
  );
}

/** Blocks longer than this fold to their first lines until expanded. */
export const CODE_FOLD_LINES = 30;
/** A one- or two-line snippet (a command, a path) reads better without a gutter. */
export const CODE_LINE_NUMBER_MIN_LINES = 3;
/** How long a copy's check mark stays in place of the copy glyph (2026-12: one second). */
export const COPY_FEEDBACK_MS = 1000;

export function codeLineCount(code: string): number {
  return code.replace(/\n$/, "").split("\n").length;
}

interface CodeBlockProps {
  code: string;
  lang: string;
  headerAction?: ReactNode;
  isStreaming?: boolean;
  /** Defer expensive tokenization until this code fence approaches its scroll viewport. */
  deferHighlight?: boolean;
}

/**
 * Syntax-highlighted code block with copy button.
 * Used as the "source" view for mermaid blocks and for all non-mermaid code fences.
 * Memoized because Prism tokenization is expensive; for plain fences (no
 * headerAction) props are stable across parent re-renders. While the owning
 * message is still streaming, the block renders as plain monospace text —
 * highlighting a growing block re-tokenizes all of it on every chunk.
 */
export const CodeBlock = memo(function CodeBlock({ code, lang, headerAction, isStreaming, deferHighlight = false }: CodeBlockProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const blockRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(!deferHighlight);
  // Long lines wrap by default, as pi's TUI shows them (C10, upstream #1369).
  const [wrap, setWrap] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const lineCount = codeLineCount(code);
  // A block keeps growing while it streams, so it only folds once complete.
  const foldable = !isStreaming && lineCount > CODE_FOLD_LINES;
  const folded = foldable && !expanded;
  const showLineNumbers = lineCount >= CODE_LINE_NUMBER_MIN_LINES;
  // A markdown fence reads as Markdown: the same roles the file panel gives a .md
  // source, so one thing does not have two readings in the app.
  const fenceTheme = /^markdown?$/.test((lang ?? "").toLowerCase()) ? markdownCodeTheme : calmCodeTheme;

  useEffect(() => {
    if (!deferHighlight) {
      setNearViewport(true);
      return;
    }
    // The same fence can survive an edit that moves the document across the
    // large-file threshold. Do not let its former eager state bypass deferral.
    setNearViewport(false);
    const node = blockRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.find((candidate) => candidate.target === node);
        if (entry) setNearViewport(entry.isIntersecting);
      },
      { root: node.closest(".file-viewer-content"), rootMargin: "800px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [deferHighlight]);

  // The header's controls are icons (2026-12), so a copy's news is the glyph: the sheet
  // answers with a check for exactly a second, and a timer a re-render or an unmount leaves
  // behind would put the copy glyph back over a block the reader is already past.
  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const copy = () => {
    copyText(code).then(() => {
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    });
  };

  return (
    <div className="markdown-code-block" ref={blockRef}>
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{lang || "text"}</span>
        <div className="markdown-code-actions">
          {headerAction}
          <button
            onClick={() => setWrap((value) => !value)}
            className={`markdown-code-action${wrap ? " is-active" : ""}`}
            aria-pressed={wrap}
            title={wrap ? t("chat.codeNoWrap") : t("chat.codeWrap")}
            aria-label={wrap ? t("chat.codeNoWrap") : t("chat.codeWrap")}
          >
            <WrapIcon />
          </button>
          <button
            onClick={copy}
            className="markdown-code-action"
            title={copied ? t("i18n.copied") : t("i18n.copy")}
            aria-label={copied ? t("i18n.copied") : t("i18n.copy")}
            aria-live="polite"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        </div>
      </div>
      <div className={`markdown-code-body${folded ? " is-folded" : ""}${wrap ? " is-wrapped" : ""}`}>
      {isStreaming || (deferHighlight && !nearViewport) ? (
        <pre
          style={{
            margin: 0,
            padding: "11px 13px",
            fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.62,
            overflowX: "auto",
            backgroundColor: "var(--code-surface)",
          }}
        >
          <code style={{ fontFamily: "var(--font-mono)" }}>{code}</code>
        </pre>
      ) : (
        <SyntaxHighlighter
          language={lang || "text"}
          style={fenceTheme}
          showLineNumbers={showLineNumbers}
          lineNumberStyle={{ color: "var(--text-dim)", fontStyle: "normal" }}
          customStyle={{
            margin: 0,
            padding: "11px 13px",
            fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.62,
            // The wrapper draws the frame; the theme carries no border or background.
            border: "none",
            borderRadius: 0,
            backgroundColor: "var(--code-surface)",
          }}
          codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
        >
          {code}
        </SyntaxHighlighter>
      )}
      </div>
      {foldable && (
        <button
          type="button"
          className="markdown-code-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t("chat.codeCollapse") : t("chat.codeExpand", { count: lineCount })}
        </button>
      )}
    </div>
  );
});
