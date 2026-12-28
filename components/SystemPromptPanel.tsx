import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Translate } from "@/lib/i18n/types";
import { MarkdownBody } from "./MarkdownBody";
import { CheckIcon, CopyIcon } from "./CodeBlockIcons";

// One card shape shared by the header's two prompt panels: the head says what the card is and
// what it is waiting for, so an empty card has a sentence and not a bare italic line. The body
// renders the prompt as markdown — both prompts are written as prose with headings, lists and
// code fences, and raw monospace text hid that structure.
interface PromptCardProps {
  title: string;
  hint: string;
  prompt: string | null;
  emptyText: string;
  translate: Translate;
  /** Fit the content: the card takes the prompt's height up to 60dvh and scrolls past it
   *  on a wide window. On a phone it takes the whole box the header placement hands it
   *  (`--top-panel-max-height`), so a real five-item first prompt reads whole instead of
   *  being cut by a 60dvh window. The system prompt card keeps its fixed reading height;
   *  the first-prompt card, whose prompt is one short paragraph most of the time, must
   *  not be a tall empty box. */
  autoHeight?: boolean;
}

function PromptMarkdownCard({ title, hint, prompt, emptyText, translate, autoHeight }: PromptCardProps) {
  // The window opens at the prompt's start. The card first shows the sidebar's clipped
  // first message and swaps in the full prompt when the detail read lands, and iPhone
  // Safari (WebKit) hands a recreated scroll element the position it had when the card
  // closed — the card reopens on item 2 with item 1 cut off above its top. The restore
  // lands in the frames after mount, after the one-shot reset (measured in WebKit at
  // 440x956 with the phone’s device pixel ratio: scrollTop 0 at commit, an out-of-range
  // 93 by the 400th millisecond, flakily, after the one-shot reset). The top is therefore
  // re-asserted every frame for 600ms — past the measured restore and far past the 120ms
  // open animation, inside which the reader cannot have started scrolling.
  // The restore is matched by element identity: WebKit remembers a scroll element's
  // offset by its id/class/position and hands it back to the element a reopened card
  // creates. A unique id per card instance (the card unmounts when it closes) makes
  // that fingerprint unmatchable, so there is no restore to race against at all.
  const scrollerId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    const start = performance.now();
    let raf = 0;
    const holdTop = () => {
      el.scrollTop = 0;
      if (performance.now() - start < 600) raf = requestAnimationFrame(holdTop);
    };
    raf = requestAnimationFrame(holdTop);
    return () => cancelAnimationFrame(raf);
  }, [prompt]);
  // The card's copy glyph, at the head's right edge: the prompt is prose the reader
  // takes to a prompt, a doc, a ticket, and dragging a selection out of a scrolling
  // card is the old way. Icon only, the same two sheets the code header and the
  // message row draw (CodeBlockIcons), and the one-second check is their confirmation.
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);
  const copyPrompt = async () => {
    if (!prompt) return;

    let copiedSuccessfully = false;
    // The Clipboard API is only exposed in secure contexts and can be absent in
    // embedded/webview browser environments. Prefer it when available, but retain
    // a synchronous fallback for those environments.
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(prompt);
        copiedSuccessfully = true;
      } catch {
        // Permission denial or an unavailable clipboard should still try the fallback.
      }
    }

    if (!copiedSuccessfully && typeof document !== "undefined") {
      const textarea = document.createElement("textarea");
      textarea.value = prompt;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.left = "-9999px";
      textarea.style.top = "0";
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copiedSuccessfully = document.execCommand("copy");
      } catch {
        copiedSuccessfully = false;
      } finally {
        textarea.remove();
      }
    }

    if (!copiedSuccessfully) return;
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, 1000);
  };
  return (
    <section className={`system-prompt-panel${autoHeight ? " system-prompt-panel--fit" : ""} app-menu`} aria-label={title}>
      <div className="system-prompt-head">
        <strong className="system-prompt-title">{title}</strong>
        <span className="system-prompt-hint">{hint}</span>
        {prompt ? (
          <button
            type="button"
            className="system-prompt-copy markdown-code-action"
            onClick={copyPrompt}
            title={copied ? translate("i18n.copied") : translate("i18n.copy")}
            aria-label={copied ? translate("i18n.copied") : translate("i18n.copy")}
            aria-live="polite"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        ) : null}
      </div>
      <div id={`system-prompt-scroll${scrollerId}`} className="system-prompt-scroll app-menu-list" ref={scrollRef}>
        {prompt ? (
          <MarkdownBody keepLineBreaks className="system-prompt-text">{prompt}</MarkdownBody>
        ) : (
          <div className="system-prompt-empty">{emptyText}</div>
        )}
      </div>
      {/* The card's surface, its head and its paddings are the app's menu tokens in
          app/native-theme.css: this panel is one `.app-menu` card, so the only rules kept
          here are the prompt's own typography and the height it reads at. Line breaks come
          from MarkdownBody's keepLineBreaks, so the container does not pre-wrap. */}
      <style>{`
        .system-prompt-panel {
          display: flex;
          height: min(600px, 75dvh);
          min-height: 220px;
          flex-direction: column;
        }        .system-prompt-panel--fit {
          height: auto;
          min-height: 0;
          max-height: 60dvh;
        }
        /* A phone's conversation column is the page: the card takes the box the header
           placement hands it (the wrapper's --top-panel-max-height, set in AppShell),
           not a 60dvh reading height. A five-item first prompt is taller than 60dvh on a
           phone, and the window cut the list — the card opened on item 2 with item 1
           above its top and the last item past its bottom. */
        @media (max-width: 640px) {
          .system-prompt-panel--fit {
            max-height: var(--top-panel-max-height, 60dvh);
          }
        }
        .system-prompt-copy {
          /* The head's right edge: the card's top-right corner. The glyph box itself
             is the shared .markdown-code-action control. */
          margin-left: auto;
          flex: 0 0 auto;
        }
        .system-prompt-scroll {
          min-height: 0;
          flex: 1;
          overflow: auto;
        }
        .system-prompt-text {
          color: var(--text-muted);
          font-family: var(--font-mono);
          font-size: 12px;
          line-height: 1.6;
          overflow-wrap: anywhere;
        }
        .system-prompt-empty {
          padding: 10px 0;
          color: var(--text-muted);
          font-size: 12px;
          font-style: italic;
        }
      `}</style>
    </section>
  );
}

interface Props {
  loading: boolean;
  prompt: string | null;
  translate: Translate;
}

export function SystemPromptPanel({ loading, prompt, translate }: Props) {
  // The head says what the card is and what it is waiting for, so an empty card has a
  // sentence and not a bare italic line. The body keeps the same words: a screen reader
  // reads the panel, and the caption is the menu row's affordance.
  const hint = prompt === null
    ? (loading ? translate("system.loading") : translate("system.load"))
    : prompt === ""
      ? translate("system.empty")
      : translate("appshell.viewInstructions");
  const emptyText = prompt === ""
    ? translate("system.empty")
    : loading
      ? translate("system.loading")
      : translate("system.load");
  return (
    <PromptMarkdownCard
      title={translate("system.prompt")}
      hint={hint}
      prompt={prompt}
      emptyText={emptyText}
      translate={translate}
    />
  );
}

export function UserFirstPromptPanel({ prompt, translate }: { prompt: string | null; translate: Translate }) {
  return (
    <PromptMarkdownCard
      title={translate("user.firstPrompt")}
      hint={translate("user.firstPrompt.view")}
      prompt={prompt ?? null}
      emptyText={translate("user.firstPrompt.empty")}
      translate={translate}
      autoHeight
    />
  );
}
