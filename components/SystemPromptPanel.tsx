import type { Translate } from "@/lib/i18n/types";
import { MarkdownBody } from "./MarkdownBody";

// One card shape shared by the header's two prompt panels: the head says what the card is and
// what it is waiting for, so an empty card has a sentence and not a bare italic line. The body
// renders the prompt as markdown — both prompts are written as prose with headings, lists and
// code fences, and raw monospace text hid that structure.
interface PromptCardProps {
  title: string;
  hint: string;
  prompt: string | null;
  emptyText: string;
  /** Fit the content: the card takes the prompt's height up to 60dvh and scrolls past it.
   *  The system prompt card keeps its fixed reading height; the first-prompt card, whose
   *  prompt is one short paragraph most of the time, must not be a tall empty box. */
  autoHeight?: boolean;
}

function PromptMarkdownCard({ title, hint, prompt, emptyText, autoHeight }: PromptCardProps) {
  return (
    <section className={`system-prompt-panel${autoHeight ? " system-prompt-panel--fit" : ""} app-menu`} aria-label={title}>
      <div className="system-prompt-head">
        <strong className="system-prompt-title">{title}</strong>
        <span className="system-prompt-hint">{hint}</span>
      </div>
      <div className="system-prompt-scroll app-menu-list">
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
      autoHeight
    />
  );
}
