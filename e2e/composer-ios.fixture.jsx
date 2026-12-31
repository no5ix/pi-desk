import { createRoot } from "react-dom/client";
import { ChatInput } from "../components/ChatInput";
import { I18nProvider } from "../hooks/useI18n";

/**
 * The composer's card and its one row, in a form WebKit (the phone's Safari engine) can lay
 * out, so the row can be measured at 390px with the keyboard open.
 *
 * The card is the app's own components/ChatInput.tsx, mounted the way the app mounts it: inside
 * the i18n provider the composer reads its labels through (mount it bare and the composer throws
 * "useI18n must be used inside I18nProvider" in the render pass, React unmounts the tree, and the
 * card that is measured never paints). The row this measures is the one the merge ships: the card
 * is `.chat-input-shell` > `.chat-input-column` > `.chat-composer`, and the card itself is one
 * row - the `+` hub (components/ComposerPlusMenu.tsx: the attach, the model, the reasoning level,
 * the tool preset, the side chat), the prompt, Send. The session controls are no longer in the
 * row: they sit under the card, in `.composer-context-row`, which is what the phone keyboard
 * rule used to reach for (globals.css hides `.chat-input-controls`, a class the fork's row does
 * not carry). The classes are the shipped ones because the component is the shipped one;
 * e2e/composer-ios.mjs asserts this shape against the sources.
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
  return (
    <I18nProvider>
      <div className="app-shell" style={{ position: "relative", height: "100dvh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div className="chat-scroll-container" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 12px 34px" }}>
          {Array.from({ length: 10 }, (_, i) => (
            <p key={i} className="markdown-body" style={{ fontSize: "var(--fs-body)", color: "var(--text)" }}>
              {"Row " + (i + 1) + ": the conversation the composer is measured above."}
            </p>
          ))}
        </div>
        {/* components/ChatWindow.tsx's own boxes: the overlay the card floats in, and the wrap
            that owns its width - and, on a phone, the chips strip that belongs under the card. */}
        <div className="chat-composer-overlay" style={{ position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 20 }}>
          <div className="chat-composer-wrap">
            <ChatInput
              draftKey="composer-ios-e2e"
              isStreaming={false}
              onSend={() => true}
              onAbort={() => {}}
              thinkingLevel="high"
              onThinkingLevelChange={() => {}}
              toolPreset="configured"
              onToolPresetChange={() => {}}
              model={{ provider: "fixture", modelId: "fixture-model" }}
              modelList={[{ id: "fixture-model", name: "Fixture model", provider: "fixture" }]}
              // The strip under the card: the project the composer is docked to. It is the row
              // the phone keyboard used to swallow, so the fixture has to ship it.
              showProjectChip
              projectPath="/tmp/fixture-project"
              projectOptions={["/tmp/fixture-project"]}
              onProjectChange={() => {}}
            />
          </div>
        </div>
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<Shell />);

