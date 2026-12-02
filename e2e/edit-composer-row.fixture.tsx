import React, { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { ChatInput, type ChatInputHandle } from "../components/ChatInput";
import { MessageView } from "../components/MessageView";
import { I18nProvider } from "../hooks/useI18n";
import type { AgentMessage, UserMessage } from "../lib/types";

/**
 * The prompt row that becomes the composer.
 *
 * The fixture mirrors components/ChatWindow.tsx's two homes for one composer instance:
 * the card is portaled into a host node, and only that node moves between the dock and
 * the editing row. The mirror is asserted in e2e/edit-composer-row.mjs against the real
 * sources, so a fixture that drifts measures nothing.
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
  const input = useRef<ChatInputHandle | null>(null);
  const dockComposerRef = useRef<HTMLDivElement | null>(null);
  const [composerHost, setComposerHost] = useState<HTMLDivElement | null>(null);
  const [editSlot, setEditSlot] = useState<HTMLDivElement | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [admitted, setAdmitted] = useState("");
  const [sent, setSent] = useState<string[]>([]);

  useLayoutEffect(() => {
    const host = document.createElement("div");
    host.className = "chat-composer-host";
    setComposerHost(host);
    return () => {
      host.remove();
    };
  }, []);

  useLayoutEffect(() => {
    if (!composerHost) return;
    const target = editSlot ?? dockComposerRef.current;
    if (!target || composerHost.parentElement === target) return;
    target.appendChild(composerHost);
    if (!editSlot) return;
    editSlot.scrollIntoView({ block: "center" });
  }, [composerHost, editSlot]);

  const composer = (
    <ChatInput
      ref={input}
      placement={editSlot ? "inline" : "dock"}
      draftKey="edit-composer-row-fixture"
      onSend={(text: string) => {
        setSent((prev) => [...prev, text]);
        setEditingEntryId(null);
      }}
      onAbort={() => {}}
      isStreaming={false}
      thinkingLevel="high"
      onThinkingLevelChange={() => {}}
      toolPreset="configured"
      onToolPresetChange={() => {}}
      model={{ provider: "fixture", modelId: "fixture" }}
      modelList={[]}
      cwd={undefined}
    />
  );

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
                  onEditContent={(message: UserMessage, entryId: string) => {
                    if (!input.current?.replaceMessage(message)) {
                      setAdmitted("blocked");
                      return;
                    }
                    setAdmitted("accepted");
                    setEditingEntryId(entryId);
                  }}
                  onEditSlot={(el: HTMLDivElement | null) => setEditSlot(el)}
                  onCancelEdit={() => setEditingEntryId(null)}
                />
              ))}
            </div>
          </div>
        </div>
        <div className="chat-composer-overlay" id="dock">
          <div ref={dockComposerRef} className="chat-composer-dock" />
          {composerHost ? createPortal(composer, composerHost) : null}
        </div>
      </div>
      <output id="editing">{editingEntryId ?? ""}</output>
      <output id="admitted">{admitted}</output>
      <output id="sent">{JSON.stringify(sent)}</output>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
