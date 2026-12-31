import { createRoot } from "react-dom/client";
import { useRef, useState } from "react";
import { ChatInput } from "../components/ChatInput";
import { I18nProvider } from "../hooks/useI18n";

/**
 * The composer's card with its corner, in the box the app puts it in, so the corner can be
 * measured on a resting card, open as the tall editor, and open with the keyboard up.
 *
 * The card is the app's own components/ChatInput.tsx, mounted the way the app mounts it: inside
 * the i18n provider the composer reads its labels through. Mount it bare and the composer throws
 * "useI18n must be used inside I18nProvider" in the render pass, React unmounts the tree, and the
 * card that is measured never paints - which is why the row timed out here. The merge also moved
 * the row's two shapes out of JSX and into app/native-theme.css (data-inline / data-stacked),
 * folded the session controls, the attach and the side chat into the one "+" hub, and wrapped the
 * card in ".chat-input-shell" > ".chat-input-column": a hand-written mirror of the old row measured
 * a composer that no longer ships. What stays in this file is the box the card floats in
 * (components/ChatWindow.tsx's overlay and wrap, over a transcript) and the composer's props; the
 * line count that gates the corner, the tall editor's height, the keyboard's room and the fold
 * that gives the collapsed box back are the composer's own code, which is the point.
 * e2e/composer-expand.mjs measures the shipped component and asserts this box and these props
 * against the sources.
 */

// The endpoints the mounted composer asks for: the other devices' copies of its draft
// (lib/composer-copies.ts, on mount) and the skill dormancy behind the slash palette. The
// fixture answers them, so nothing in the measured page parses an HTML page as JSON.
const realFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("/api/composer-copies")) {
    return Promise.resolve(new Response(JSON.stringify({ copies: [], token: "fixture-token" }), { status: 200, headers: { "content-type": "application/json" } }));
  }
  if (url.includes("/api/skills")) {
    return Promise.resolve(new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  }
  if (url.includes("/api/file-index")) {
    return Promise.resolve(new Response(JSON.stringify({ files: [] }), { status: 200, headers: { "content-type": "application/json" } }));
  }
  return realFetch(input, init);
};

function Shell() {
  const input = useRef(null);
  const params = new URLSearchParams(window.location.search);
  const [expanded, setExpanded] = useState(params.get("expanded") === "1");
  return (
    <I18nProvider>
      <div className="app-shell" style={{ position: "relative", height: "100dvh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div className="chat-scroll-container" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 12px 34px" }}>
          {Array.from({ length: 14 }, (_, i) => (
            <p key={i} className="markdown-body" style={{ fontSize: "var(--fs-body)", color: "var(--text)" }}>
              {"Row " + (i + 1) + ": the transcript the composer floats over, so the card's growth can be seen against the shell's own bottom edge."}
            </p>
          ))}
        </div>
        {/* components/ChatWindow.tsx's own boxes: the overlay the card floats in, and the wrap
            that owns its width (and, on a phone, the chips strip under the card). */}
        <div className="chat-composer-overlay" style={{ position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 20 }}>
          <div className="chat-composer-wrap">
            <ChatInput
              ref={input}
              draftKey="composer-expand-e2e"
              isStreaming={false}
              onSend={() => true}
              onAbort={() => {}}
              thinkingLevel="high"
              onThinkingLevelChange={() => {}}
              toolPreset="configured"
              onToolPresetChange={() => {}}
              model={{ provider: "fixture", modelId: "fixture-model" }}
              modelList={[{ id: "fixture-model", name: "Fixture model", provider: "fixture" }]}
              // The corner is the composer's own: it is gated on canExpand, and from the first
              // press the composer owns the expanded state (components/ChatInput.tsx).
              canExpand
              initialExpanded={expanded}
              onExpandedChange={setExpanded}
            />
          </div>
        </div>
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<Shell />);

