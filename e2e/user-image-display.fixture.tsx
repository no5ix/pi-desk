import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { ChatInput, type ChatInputHandle } from "../components/ChatInput";
import { MessageView } from "../components/MessageView";
import { I18nProvider } from "../hooks/useI18n";
import type { UserMessage, ImageContent } from "../lib/types";

const note = "[Image: original 2100x1180, displayed at 2000x1124. Multiply coordinates by 1.05 to map to original image.]";
const image: ImageContent = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==" } };
const optimistic: UserMessage = { role: "user", content: [{ type: "text", text: "describe" }, image], timestamp: 1 };
const delivered: UserMessage = { ...optimistic, content: [{ type: "text", text: `describe\n\n[Image converted from image/tiff to image/png.]\n${note}` }, image] };
function Fixture() {
  const [message, setMessage] = useState(optimistic);
  const [draft, setDraft] = useState<UserMessage | null>(null);
  const dockInput = useRef<ChatInputHandle>(null);
  const editInput = useRef<ChatInputHandle>(null);
  const [editing, setEditing] = useState(false);
  // The shell's shape, mirrored: the conversation's composer is rendered in the dock, and the
  // prompt being rewritten opens its own composer in its row (components/ChatWindow.tsx).
  const [editSlot, setEditSlot] = useState<HTMLDivElement | null>(null);
  // The shell passes stable callbacks (useCallback), and the fixture must too: an inline arrow
  // changes identity on every render, React detaches and re-attaches the slot ref, and the row's
  // card remounts — a shape the app never has.
  const handleEditContent = useCallback((message: UserMessage) => {
    // components/ChatWindow.tsx: the row opens its own card; the dock's composer is never part
    // of an edit, so a draft down there never refuses an edit up here.
    setDraft(message); setEditing(true);
  }, []);
  const handleEditSlot = useCallback((el: HTMLDivElement | null) => setEditSlot(el), []);
  const handleCancelEdit = useCallback(() => setEditing(false), []);
  useEffect(() => {
    if (!editing || !editSlot) return;
    editInput.current?.replaceMessage(message);
  }, [editing, editSlot, message]);
  return <I18nProvider>
    <button onClick={() => setMessage(delivered)}>Deliver normalized event</button>
    <button onClick={() => setMessage(JSON.parse(JSON.stringify(delivered)))}>Load history</button>
    <button onClick={() => { if (draft) setMessage({ ...draft, content: [{ type: "text", text: `describe\n\n${note}` }, image] }); }}>Resend edit</button>
    <MessageView message={message} entryId="user-entry" isEditing={editing} onCancelEdit={handleCancelEdit} onEditSlot={handleEditSlot} onEditContent={handleEditContent} />
    <div className="chat-composer-overlay">
      <div className="chat-composer-dock">
        <ChatInput ref={dockInput} placement="dock" draftKey="image-display-dock" onSend={() => {}} onAbort={() => {}}
          isStreaming={false} thinkingLevel="high" onThinkingLevelChange={() => {}}
          toolPreset="configured" onToolPresetChange={() => {}}
          model={{ provider: "fixture", modelId: "fixture" }} modelList={[]} />
      </div>
      {editSlot && editing && createPortal(
        <ChatInput ref={editInput} placement="inline" autoFocus draftKey="image-display-edit" onSend={() => {}} onAbort={() => {}}
          isStreaming={false} thinkingLevel="high" onThinkingLevelChange={() => {}}
          toolPreset="configured" onToolPresetChange={() => {}}
          model={{ provider: "fixture", modelId: "fixture" }} modelList={[]} />,
        editSlot,
      )}
    </div>
    <output id="draft">{JSON.stringify(draft)}</output>
    <output id="stored">{JSON.stringify(delivered)}</output>
  </I18nProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
