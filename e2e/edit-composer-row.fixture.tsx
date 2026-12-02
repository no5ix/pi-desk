import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { ChatInput, type ChatInputHandle } from "../components/ChatInput";
import { MessageView } from "../components/MessageView";
import { I18nProvider } from "../hooks/useI18n";
import type { AgentMessage, UserMessage } from "../lib/types";

/**
 * Two composers, two drafts.
 *
 * The fixture mirrors components/ChatWindow.tsx: the conversation's card is rendered in the
 * dock, and a prompt the reader rewrites opens its OWN card in its row (portal-rendered into
 * the box components/MessageView.tsx publishes in place of the bubble). The mirror is asserted
 * against the real sources in e2e/edit-composer-row.mjs, so a fixture that drifts measures
 * nothing.
 */
const prompt = (text: string): UserMessage => ({ role: "user", content: text, timestamp: 1 });
const answer = (text: string): AgentMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "fixture",
  provider: "fixture",
  model: "fixture",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "endTurn",
  timestamp: 2,
} as AgentMessage);

// MessageView reads a turn's tool results as a Map; this conversation has none.
const noResults = new Map<string, never>();

const rows: { message: AgentMessage; entryId: string }[] = [
  { message: prompt("first prompt"), entryId: "e1" },
  { message: answer("a reply with enough words to make the conversation scroll, so the edited row sits inside a list that clips its own content."), entryId: "e2" },
  { message: prompt("implement the light theme edit tab selection colour"), entryId: "e3" },
  { message: answer("a second reply, long enough that the column scrolls and the edited prompt is not at the edge of the viewport when the reader clicks under it."), entryId: "e4" },
  { message: prompt("third prompt"), entryId: "e5" },
  { message: answer("a third reply."), entryId: "e6" },
];

function Fixture() {
  const dockInput = useRef<ChatInputHandle>(null);
  const editInput = useRef<ChatInputHandle>(null);
  const [editSlot, setEditSlot] = useState<HTMLDivElement | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [sent, setSent] = useState<{ source: string; text: string }[]>([]);

  // The prompt the row is rewriting, for the card that opens in it.
  const editingMessage = editingEntryId
    ? (rows.find((row) => row.entryId === editingEntryId)?.message as UserMessage | undefined) ?? null
    : null;

  // The shell's callbacks are stable (useCallback), and the fixture mirrors that: an inline
  // arrow changes identity every render, React detaches and re-attaches the slot ref, and the
  // row's card remounts — a shape the app never has.
  const handleEditContent = useCallback((_message: UserMessage, entryId: string) => {
    // components/ChatWindow.tsx: the row opens its own card, and the dock's composer is never
    // part of an edit, so nothing here is refused.
    setEditingEntryId(entryId);
  }, []);
  const handleEditSlot = useCallback((el: HTMLDivElement | null) => setEditSlot(el), []);
  const handleCancelEdit = useCallback(() => setEditingEntryId(null), []);

  // The row's card opens with the prompt it rewrites (components/ChatWindow.tsx).
  useEffect(() => {
    if (!editingMessage || !editSlot) return;
    editInput.current?.replaceMessage(editingMessage);
  }, [editingMessage, editSlot]);

  // Every prop the two cards share, as the shell keeps one object for both.
  const composerProps = {
    onAbort: () => {},
    isStreaming: false,
    thinkingLevel: "high" as const,
    onThinkingLevelChange: () => {},
    toolPreset: "configured" as const,
    onToolPresetChange: () => {},
    model: { provider: "fixture", modelId: "fixture" },
    modelList: [],
    cwd: undefined,
  };

  return (
    <I18nProvider>
      <div className="app-root-column">
        <div className="chat-scroll-container min-w-0 flex-1 overflow-x-hidden overflow-y-scroll pt-4" id="scroller">
          <div style={{ minWidth: 0, padding: "0 24px" }}>
            <div style={{ width: "100%", maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
              {rows.map((row) => (
                <MessageView
                  key={row.entryId}
                  message={row.message}
                  entryId={row.entryId}
                  toolResults={noResults}
                  isEditing={editingEntryId === row.entryId}
                  onEditContent={handleEditContent}
                  onEditSlot={handleEditSlot}
                  onCancelEdit={handleCancelEdit}
                />
              ))}
            </div>
          </div>
        </div>
        <div className="chat-composer-overlay" id="dock">
          <div className="chat-composer-dock">
            <ChatInput
              ref={dockInput}
              {...composerProps}
              placement="dock"
              draftKey="edit-composer-row-dock"
              onSend={(text: string) => setSent((prev) => [...prev, { source: "dock", text }])}
            />
          </div>
          {editSlot && editingMessage && createPortal(
            <ChatInput
              ref={editInput}
              {...composerProps}
              placement="inline"
              autoFocus
              draftKey="edit-composer-row-edit"
              onSend={(text: string) => {
                setSent((prev) => [...prev, { source: "edit", text }]);
                setEditingEntryId(null);
              }}
            />,
            editSlot,
          )}
        </div>
      </div>
      <output id="editing">{editingEntryId ?? ""}</output>
      <output id="sent">{JSON.stringify(sent)}</output>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
