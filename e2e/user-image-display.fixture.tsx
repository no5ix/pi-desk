import React, { useLayoutEffect, useRef, useState } from "react";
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
  const input = useRef<ChatInputHandle>(null);
  const dockSlot = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [admitted, setAdmitted] = useState("");
  // The shell's shape, mirrored: one composer instance in a host node, and the node moves
  // between the dock and the prompt row being edited (components/ChatWindow.tsx).
  const [composerHost, setComposerHost] = useState<HTMLDivElement | null>(null);
  const [editSlot, setEditSlot] = useState<HTMLDivElement | null>(null);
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
    const target = editSlot ?? dockSlot.current;
    if (!target || composerHost.parentElement === target) return;
    target.appendChild(composerHost);
    if (!editSlot) return;
    editSlot.scrollIntoView({ block: "center" });
  }, [composerHost, editSlot]);
  return <I18nProvider>
    <button onClick={() => setMessage(delivered)}>Deliver normalized event</button>
    <button onClick={() => setMessage(JSON.parse(JSON.stringify(delivered)))}>Load history</button>
    <button onClick={() => { if (draft) setMessage({ ...draft, content: [{ type: "text", text: `describe\n\n${note}` }, image] }); }}>Resend edit</button>
    <MessageView message={message} entryId="user-entry" isEditing={editing} onCancelEdit={() => setEditing(false)} onEditSlot={(el) => setEditSlot(el)} onEditContent={(message) => {
      if (!input.current?.replaceMessage(message)) { setAdmitted("blocked"); return; }
      setDraft(message); setEditing(true); setAdmitted("accepted");
    }} />
    <output id="admitted">{admitted}</output>
    <div className="chat-composer-overlay">
      <div className="chat-composer-dock" ref={dockSlot} />
      {composerHost ? createPortal(<ChatInput ref={input} placement={editSlot ? "inline" : "dock"} draftKey="image-display-fixture" onSend={() => {}} onAbort={() => {}}
        isStreaming={false} thinkingLevel="high" onThinkingLevelChange={() => {}}
        toolPreset="configured" onToolPresetChange={() => {}}
        model={{ provider: "fixture", modelId: "fixture" }} modelList={[]} />, composerHost) : null}
    </div>
    <output id="draft">{JSON.stringify(draft)}</output>
    <output id="stored">{JSON.stringify(delivered)}</output>
  </I18nProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
