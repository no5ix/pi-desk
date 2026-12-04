import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useSelectionToolbar } from "@/hooks/useSelectionToolbar";

/**
 * The selected-text strip, mounted for real, with nothing around it.
 *
 * `e2e/selection-toolbar.mjs` drives this in Chromium: a mouse drag that must
 * make a selection and open the strip, a tap that must close it, the iOS
 * sequence (a pointer that goes down and is cancelled by the browser's own
 * selection gesture) that must close the strip **and leave the selection
 * alone**, a scroll, the bound, and the strip's own two buttons.
 *
 * The handlers mirror `ChatWindow`'s exactly: "Quote" closes without touching
 * the page (upstream #1319's caret rule), "Ask in side chat" opens the strip's
 * small composer and clears the selection in the same gesture.
 */
const autoHideMs = Number(new URLSearchParams(window.location.search).get("autohide") ?? "");

function Harness() {
  const rootRef = useRef(null);
  const toolbarRef = useRef(null);
  const [inputOpen, setInputOpenState] = useState(false);
  const { selection, captureFromPointerUp, close, setInputOpen } = useSelectionToolbar({
    enabled: true,
    rootRef,
    toolbarRef,
    autoHideMs: Number.isFinite(autoHideMs) && autoHideMs > 0 ? autoHideMs : undefined,
    onClose: () => setInputOpenState(false),
  });

  const openQuoteInput = () => {
    setInputOpen(true);
    setInputOpenState(true);
    window.getSelection()?.removeAllRanges();
  };

  return (
    <div style={{ padding: 24 }}>
      <div id="quoted" data-testid="quoted">{selection ? selection.text : ""}</div>
      <div id="input-state" data-testid="input-state">{inputOpen ? "open" : "closed"}</div>
      <div
        ref={rootRef}
        data-testid="transcript"
        onPointerUp={captureFromPointerUp}
        style={{ height: 96, overflow: "auto", fontSize: 20, lineHeight: "30px", userSelect: "text" }}
      >
        <p data-message-role="assistant" data-entry-id="e1">
          Timestamp Friday December fourth alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi
          omicron pi rho sigma tau upsilon phi chi psi omega, and a second line of the same paragraph so the box
          above has real content to move.
        </p>
        <p>A third paragraph: the box is shorter than its content, so a scroll of it is a scroll, not a no-op.</p>
      </div>
      <div data-testid="blank" style={{ height: 140, background: "rgba(127,127,127,0.08)" }} />
      {selection && (
        <div
          ref={toolbarRef}
          data-testid="toolbar"
          style={{ position: "fixed", bottom: 8, left: 8, padding: 8, border: "1px solid #777", background: "#fff", color: "#111" }}
        >
          <button data-testid="quote" onMouseDown={(event) => event.preventDefault()} onClick={close}>Quote</button>
          <button data-testid="side" onMouseDown={(event) => event.preventDefault()} onClick={openQuoteInput}>Ask in side chat</button>
          {inputOpen && <input data-testid="quote-input" defaultValue={`> ${selection.text}`} />}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
