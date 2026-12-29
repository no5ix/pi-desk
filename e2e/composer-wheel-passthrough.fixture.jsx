import { createRoot } from "react-dom/client";
import { useState } from "react";

/**
 * The chat's composer band, mounted for measurement.
 *
 * The composer is an overlay: it spans the chat column's whole width and rises
 * from the bottom, over the live "Edited files" card. The band's own box is
 * empty at the sides of the composer card and the live card, and a reader whose
 * pointer is out there is aiming at the conversation. When the band takes the
 * pointer, the wheel over those margins does nothing at all — a dead zone as tall
 * as the composer. The band lets the wheel through; its children keep the pointer.
 *
 * `?unfixed=1` restores the old band (the overlay, its live-files row and the
 * composer's shell all take the pointer) so the check can prove it measures the
 * dead zone it was written for.
 */
const params = new URLSearchParams(window.location.search);
const unfixed = params.get("unfixed") === "1";

function ChatBandFixture() {
  const [opened, setOpened] = useState(0);
  const [sendLaterClicks, setSendLaterClicks] = useState(0);
  return (
    <div
      className="chat-window chat-content"
      style={{ position: "relative", height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden" }}
    >
      <div
        ref={(node) => {
          if (node) node.id = "chat-scroll";
        }}
        className="chat-scroll-container"
        style={{ flex: "1 1 auto", minHeight: 0, overflowY: "scroll", paddingTop: 16 }}
      >
        <div style={{ minWidth: 0, padding: "0 16px" }}>
          <div style={{ width: "100%", maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            {Array.from({ length: 24 }, (_, i) => (
              <div key={i} className="message-assistant">
                <div className="message-assistant-content">
                  <div className="markdown-body">
                    <p>Reply {i}: a paragraph of the conversation, long enough that the page has to be scrolled to read the rest of it.</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div
        className="chat-composer-overlay"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 20, paddingInline: 12 }}
      >
        <div className="chat-live-files" data-probe="live-band">
          <div className="chat-live-files-inner">
            <div className="turn-files-card">
              <button type="button" className="turn-files-header" data-probe="card-header" onClick={() => setOpened((v) => v + 1)}>
                <span className="turn-files-title">Edited 3 files</span>
              </button>
              <div className="turn-files-list is-open">
                <div className="turn-files-list-inner">
                  {["FileViewer.tsx", "native-theme.css", "AppShell.tsx"].map((name) => (
                    <div key={name} className="turn-files-row">
                      <span className="turn-files-name">{name}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="composer-prepare-row chat-send-later-prepare" data-probe="send-later-band">
          <div className="chat-send-later-dock">
            <div className="chat-send-later-dock-row">
              <div className="send-later-pending">
                <div className="composer-send-later-row send-later-pending-row">
                  <button
                    type="button"
                    className="composer-send-later-action"
                    data-probe="send-later-action"
                    onClick={() => setSendLaterClicks((value) => value + 1)}
                  >
                    Send now
                  </button>
                </div>
                <div className="send-later-pending-bubble" data-probe="send-later-bubble">
                  <span className="send-later-pending-text">{Array.from({ length: 40 }, (_, index) => `Line ${index + 1}: a prompt waiting for its moment.`).join("\n")}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
        <fieldset
          className="chat-input-shell"
          data-probe="composer-shell"
          style={{ margin: 0, border: 0, background: "transparent", padding: "0 16px 8px" }}
        >
          <div className="chat-composer-editor" style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            <textarea className="chat-input-textarea" rows={1} placeholder="Message Pi…" />
          </div>
        </fieldset>
      </div>

      {/* The counter, out of the layout: the check reads it, the pointer never meets it. */}
      <span data-probe="opened" style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none" }}>{opened}</span>
      <span data-probe="send-later-clicks" style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none" }}>{sendLaterClicks}</span>
      {unfixed ? (
        <style>{`
          .chat-composer-overlay,
          .chat-composer-overlay > *,
          .chat-live-files,
          .chat-input-shell { pointer-events: auto; }
        `}</style>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<ChatBandFixture />);
