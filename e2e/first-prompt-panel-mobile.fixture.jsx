
import { createRoot } from "react-dom/client";
import { useLayoutEffect, useRef, useState } from "react";
import { I18nProvider, useI18n } from "@/hooks/useI18n";
import { UserFirstPromptPanel } from "@/components/SystemPromptPanel";
import { AGENT_PANEL_EDGE_GUTTER, SYSTEM_PROMPT_PANEL_WIDTH, placeHeaderCard } from "@/lib/top-panel-placement";

/**
 * The User First Prompt card on a phone, in a real browser.
 *
 * The report: opening the card on a phone showed the numbered list's items 2, 3,
 * 4 and 5 with the first item cut off above the card — the card caps itself at
 * 60dvh, and a real five-item first prompt is taller, so the card was a small
 * scroll window sitting in the middle of the prompt: the reader saw the middle of
 * the list and had to hunt for its ends. The card must take the box the header
 * placement hands it (--top-panel-max-height) on a phone, so the prompt reads
 * whole, and the window must open at item 1: a phone's WebKit hands a recreated
 * scroll element the position it had before the card closed, and the card reopens
 * in the middle of the list.
 */
const PROMPT = [
  "1. i run the build, the code compiled, and the build process left running (the desktop app's adopted runtime is not stopped by the build script), the terminal tab shows the old output and the task monitor stays at one line, and reopening the app a minute later finds the same stale build with no way to see what the runtime is doing right now",
  "2. i use '/bg-tasks' command to see background tasks, but after the panel popped out in the pic2, i couldn't close it even if i click the 'close' button or reload the webpage, the card covers the conversation and every tap lands on it",
  "3. if a evaluator's decision is 'Continue', there shouldn't be a supervisor notice in the pic1, it's unnecessary, the continue decision shouldn't affect the ai agent and it's unnecessary for ai agent to know a evaluator continue decision's note or notice, and a notice that repeats the worker's own last sentence in the app's words adds a row nobody reads and costs the conversation a scroll",
  "4. in the session, https://macb00kpr0m4.tailscale.net/?session=01a27abf-6fe3-7651-aab6-0f50bcf1c082, in the pic3, it created background tasks and it is compiling the code, but there's no background tasks icon in the conversation header, and the session just incorrectly display it as completed while the compile is still running",
  "5. in the pic4, on any device, i should be able to click the error or warning on the git view bottom status bar to see its details, it should pop out a same tip as its hovering over tip on the status line, and the tip must name the file and the line it points at, with the same shape, the same ink and the same dismissal rule the rest of the status bar's tips already follow",
].join("\n");

function Workbench() {
  const { t } = useI18n();
  const topBarRef = useRef(null);
  const [pos, setPos] = useState(null);
  const [open, setOpen] = useState(true);

  useLayoutEffect(() => {
    const place = () => {
      const bar = topBarRef.current?.getBoundingClientRect();
      if (!bar) return;
      const isMobile = window.matchMedia("(max-width: 640px)").matches;
      setPos(placeHeaderCard(bar, isMobile, SYSTEM_PROMPT_PANEL_WIDTH));
    };
    place();
    window.addEventListener("resize", place);
    const observer = new ResizeObserver(place);
    if (topBarRef.current) observer.observe(topBarRef.current);
    return () => {
      window.removeEventListener("resize", place);
      observer.disconnect();
    };
  }, []);

  return (
    <div className="app-main-column" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
      <div ref={topBarRef} className="app-topbar" data-compact="true" style={{ display: "flex", alignItems: "center", flexShrink: 0, gap: 2 }}>
        <div className="app-topbar-title">
          <span>Seven pi-desk Bugs Fixed and Pushed</span>
          <span className="app-topbar-subtitle-row"><span>test-merge/t…</span></span>
        </div>
        <button id="toggle" onClick={() => setOpen((v) => !v)}>toggle</button>
      </div>
      {open && pos && (
        <div
          id="panel-layer"
          className="top-panel-card"
          style={{
            position: "fixed",
            top: pos.top,
            left: pos.left,
            width: pos.width,
            maxHeight: `calc(100dvh - ${pos.top}px - ${AGENT_PANEL_EDGE_GUTTER}px)`,
            "--top-panel-max-height": `calc(100dvh - ${pos.top}px - ${AGENT_PANEL_EDGE_GUTTER}px)`,
            overflowY: "visible",
            zIndex: 500,
          }}
        >
          <UserFirstPromptPanel prompt={PROMPT} translate={t} />
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nProvider><Workbench /></I18nProvider>,
);

