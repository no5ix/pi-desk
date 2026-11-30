import { createRoot } from "react-dom/client";
import { useState } from "react";

/**
 * The phone's panel, mounted for measurement.
 *
 * Opened on a phone, the right panel is the whole viewport: its top edge is the
 * window's, so the conversation's header — the session title, the project chip,
 * the bar's actions — disappears behind it, exactly as it does behind the left
 * drawer. It used to sit 52px down with the header painted above a panel the
 * reader had just opened, and the strip's expand button switched between those two
 * boxes. With the header covered there is nothing left to switch, so the button is
 * hidden at phone width and the card's own `×` is the way out
 * (`e2e/panel-collapse.mjs` measures that press).
 *
 * This mounts the panel's real header row, the chat's topbar as its sibling, and
 * the app's real stylesheets at a phone width, so `e2e/mobile-panel-expand.mjs`
 * can measure the boxes and hit-test the header's centre — and push the card back
 * down 52px to show the same hit test seeing the bug.
 */

function PhonePanel() {
  const [open] = useState(true);
  const [expanded, setExpanded] = useState(false);
  // The shell's rule: on a phone the panel is an overlay, and the strip's expand
  // control is not drawn at phone width. The element stays in the DOM so the
  // measurement can say so.
  const viewportFull = open && expanded;

  return (
    <>
      <div
        className="app-topbar"
        data-role="chat-topbar"
        style={{ position: "fixed", top: 0, left: 0, right: 0, height: 52, zIndex: 1, background: "var(--bg-panel)", borderBottom: "var(--hairline) solid var(--border)" }}
      />
      <div
        id="file-panel"
        className={`right-panel-container${open ? " right-panel-open" : " right-panel-closed"}${viewportFull ? " right-panel-full-width" : ""}`}
      >
        <div className="right-panel-tab-strip">
          <div className="file-tab-bar-slot">
            <div className="file-tab file-tab--git" role="tab" aria-selected="true" data-tab-id="git:panel">
              <span className="file-tab-label">Git</span>
            </div>
          </div>
          <button
            type="button"
            className="file-workbench-icon-button file-tree-toggle is-active"
            aria-label="File tree"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" fill="none" stroke="currentColor" strokeWidth="1.75" /></svg>
          </button>
          <button
            type="button"
            className="file-panel-expand-button"
            onClick={() => setExpanded((value) => !value)}
            aria-controls="file-panel"
            aria-pressed={viewportFull}
            title="Expand to the whole screen"
            aria-label="Expand to the whole screen"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 4h5v5M9 20H4v-5M20 15v5h-5M4 9V4h5" />
            </svg>
          </button>
        </div>
        <div className="git-panel" data-role="git-view">
          <div className="git-branch-list">
            <div className="git-branch-row"><span className="git-branch-name">feat/branchshift-integration-editor</span></div>
          </div>
        </div>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")).render(<PhonePanel />);
