import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyPanelWidthFold } from "@/lib/panel-fold-motion";

/**
 * The File List column's slide, in a real browser, over the AppShell DOM contract:
 * `.right-panel-body` (a flex row), the resize handle, `.file-tree-panel` with its
 * `--file-tree-width`, the toolbar and the tree inside, and the toggle button.
 * The phase machine is AppShell's (open / entering / leaving / closed, gesture
 * ref), and the engine is the real module — this measures the same code the shell
 * runs. The user's report: clicking the File List button flipped `display` in one
 * frame; the column must now slide in and out, and the tree inside must not
 * squash while the plate slides.
 */
const WIDTH = 240;
const ROWS = 40;

export function Fixture() {
  const [shown, setShown] = useState(false);
  const [phase, setPhase] = useState("closed");
  const panelRef = useRef(null);
  useEffect(() => {
    setPhase((prev) => {
      if (shown) return prev === "closed" ? "open" : prev;
      if (prev === "open" || prev === "entering") return "leaving";
      return prev;
    });
  }, [shown]);
  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element || (phase !== "entering" && phase !== "leaving")) return;
    const currentPhase = phase;
    applyPanelWidthFold(element, {
      closed: currentPhase === "leaving",
      animateOpen: currentPhase === "entering",
      onSettled: () => setPhase((current) => {
        if (current !== currentPhase) return current;
        return currentPhase === "leaving" ? "closed" : "open";
      }),
    });
  }, [phase]);
  const hidden = phase === "closed";
  return (
    <div className="right-panel-body" data-testid="panel-body">
      <button
        type="button"
        className="file-workbench-icon-button file-tree-toggle"
        aria-pressed={shown}
        onClick={() => {
          if (shown) {
            setShown(false);
            setPhase("leaving");
          } else {
            setShown(true);
            setPhase("entering");
          }
        }}
      >
        files
      </button>
      <div
        className="panel-resize-handle file-tree-resize-handle"
        data-resize-handle="file-tree"
        hidden={hidden}
      />
      <div
        id="file-tree-panel"
        className="file-tree-panel"
        data-fold={phase === "entering" ? "opening" : phase === "leaving" ? "closing" : undefined}
        hidden={hidden}
        style={{ "--file-tree-width": `${WIDTH}px` }}
        ref={panelRef}
      >
        <div className="context-panel-files-toolbar">
          <span className="context-panel-files-toolbar-title">Files</span>
        </div>
        <div className="file-tree-scroll">
          {Array.from({ length: ROWS }, (_, index) => (
            <div key={index} className="file-tree-row">
              a-file-in-the-project-with-a-long-name-{index}.ts
            </div>
          ))}
        </div>
      </div>
      <div className="right-panel-editor" data-testid="editor" />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
