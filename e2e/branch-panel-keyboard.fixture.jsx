import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider, useI18n } from "@/hooks/useI18n.tsx";
import { ProjectContextMenuPanel } from "@/components/ProjectContextMenu.tsx";
import {
  MENU_GAP,
  MENU_MARGIN,
  menuExpectedHeight,
  menuRoomOnSide,
  placeMenuWithinViewport,
  visibleViewportBox,
} from "@/lib/menu-placement";
import {
  getTopbarBoundary,
  portalledMenuBounds,
} from "@/lib/composer-panel-placement";

/**
 * The composer's branch panel, on a phone, with the software keyboard up.
 *
 * The report is an iPhone screenshot: the new-worktree form opened above the composer, in the
 * band the keyboard occupies — "on mobile devices, this panel should show up below the
 * conversation header, don't overlap with the keyboard below".
 *
 * The shape of the failure is the phone's: iOS keeps the **layout** viewport at the screen's full
 * height (956px) and shrinks only the **visual** one, so the composer's chip is a control at
 * y≈667 of a visible box that ends at 400. A panel anchored to that control is placed at 482 and
 * its field, its Create row and the keys share the same pixels.
 *
 * This mounts the real `ProjectContextMenuPanel` in the app's real chrome (the shell row, the
 * sidebar sibling, the topbar that paints over the chat column, the clipper, the composer row at
 * the column's bottom) with the app's real stylesheet, and opens it on the new-worktree page.
 * The open handler mirrors `components/ComposerBranchMenu.tsx`'s `openMenu` call for a phone —
 * the same helpers, the same options — and `e2e/branch-panel-keyboard.mjs` asserts this fixture
 * against that source, so a fixture that drifts measures nothing.
 *
 * The keyboard is not faked in here: `e2e/branch-panel-keyboard.mjs` scripts the visual viewport
 * the way `e2e/model-selector.mjs` does and dispatches the viewport's own `resize`, which is the
 * only news `hooks/useMenuPlacement.ts` gets on iOS.
 *
 * `?pin=0` is the control: the same panel with the pin taken away, i.e. anchored to the chip.
 * `?shell=` is the layout viewport's height, so the harness can put the chip under the keyboard.
 */

const ROOT = "/Users/dev/pi-desk";
// The panel's content cap, under the name components/ComposerBranchMenu.tsx gives it
// (PANEL_MAX_CONTENT_WIDTH_PX; it was MOBILE_MENU_MAX_WIDTH_PX before the panel's width
// rule grew the column it is measured against).
const PANEL_MAX_CONTENT_WIDTH_PX = 420;
const PIN = new URL(window.location.href).searchParams.get("pin") !== "0";

const loadedMenu = {
  root: ROOT,
  projectRoot: ROOT,
  isGit: true,
  branches: ["main", "wt/session-memory-reliability", "wt/load-session-scroll-fail"],
  remoteBranches: ["origin/main"],
  worktrees: [{ path: ROOT, branch: "main", isMain: true }],
  loaded: true,
};

/** The panel with the app's real words: the sentence the form leads with is what wraps, so the
 *  measured box is only a measurement with the real strings in it. */
function BranchPanel(props) {
  const { t } = useI18n();
  return <ProjectContextMenuPanel {...props} t={t} />;
}

function App() {
  const menuRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [anchor, setAnchor] = useState(null);
  const [newBranch, setNewBranch] = useState("wt/pi-gpt-session-scroll");
  const [panelWidth, setPanelWidth] = useState(null);
  const [panelMinWidth, setPanelMinWidth] = useState(null);

  // The chip's own opening, mirrored for a phone: the visible box, the conversation header as the
  // boundary above, the conversation column as the box side to side, the width the phone's panel
  // is born at, the page that opens upward — pinned to the header.
  const openMenu = useCallback((event) => {
    const button = event.currentTarget;
    const rect = button.getBoundingClientRect();
    const box = visibleViewportBox();
    const topLimit = getTopbarBoundary(button);
    const bounds = portalledMenuBounds(button) ?? { left: box.left, right: box.left + box.width };
    const width = Math.min(PANEL_MAX_CONTENT_WIDTH_PX, Math.max(0, box.width - 2 * MENU_MARGIN));
    const side = "above";
    const pinToTop = PIN;
    const expected = Math.min(menuExpectedHeight(box.height), Math.max(0, rect.top - MENU_GAP - topLimit));
    const placed = placeMenuWithinViewport(
      { top: rect.top, bottom: rect.bottom, right: rect.right },
      { width, height: expected > 0 ? expected : menuExpectedHeight(box.height) },
      box,
      { gap: MENU_GAP, topLimit, side, pinToTop },
    );
    const maxLeft = Math.max(bounds.left, bounds.right - width);
    setPos({ top: placed.top, left: Math.min(Math.max(placed.left, bounds.left), maxLeft) });
    setPanelWidth(null);
    setPanelMinWidth(width);
    setAnchor({ top: rect.top, bottom: rect.bottom, right: rect.right });
    setOpen(true);
  }, []);

  // The numbers the shipped code produced, so the harness can name the pre-fix placement without
  // a second implementation of the panel: the anchor's own spot, clamped only by the header.
  const legacyTop = () => {
    const box = visibleViewportBox();
    const chip = document.querySelector(".chat-branch-context")?.getBoundingClientRect();
    if (!chip) return null;
    const panel = document.querySelector(".sidebar-project-context-menu");
    const topLimit = getTopbarBoundary(panel ?? document.body);
    const height = panel?.getBoundingClientRect().height ?? 0;
    const floor = Math.max(box.top + MENU_MARGIN, topLimit);
    return Math.max(floor, chip.top - MENU_GAP - height);
  };
  if (typeof window !== "undefined") {
    window.__legacyPlacement = {
      top: legacyTop,
      room: () => {
        const box = visibleViewportBox();
        const chip = document.querySelector(".chat-branch-context")?.getBoundingClientRect();
        const panel = document.querySelector(".sidebar-project-context-menu");
        if (!chip) return null;
        return menuRoomOnSide(
          { top: chip.top, bottom: chip.bottom, right: chip.right },
          "above",
          box,
          { topLimit: getTopbarBoundary(panel ?? document.body) },
        );
      },
    };
  }

  return (
    <I18nProvider>
      <div style={{ display: "flex", height: "100vh", minHeight: 0 }}>
        <aside className="app-sidebar" style={{ width: 0, flexShrink: 0 }} />
        <div className="app-main-column" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
          <header className="app-topbar">
            <div className="app-topbar-title">
              <span>New session</span>
              <span className="app-topbar-subtitle-row">
                <small className="app-topbar-project">pi-desk</small>
                <small className="app-topbar-context">wt/session-memory-reliability</small>
              </span>
            </div>
          </header>
          <div className="chat-window chat-content relative flex h-full min-w-0 flex-col overflow-hidden"
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
            <div className="chat-scroll-container min-w-0 flex-1 overflow-x-hidden overflow-y-scroll pt-4"
              style={{ flex: "1 1 0%", minHeight: 0, overflowY: "auto", overflowX: "hidden", minWidth: 0, paddingTop: 16 }}>
              <div style={{ padding: "0 14px", fontSize: "var(--fs-body)", color: "var(--text-muted)" }}>
                Good evening. What should we work on?
              </div>
            </div>
            <div className="chat-composer" style={{ padding: "10px 12px", flexShrink: 0 }}>
              <div className="chat-composer-actions" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button type="button" className="native-toolbar-button composer-attach-button" style={{ width: 32, height: 32 }}>+</button>
                <button type="button" className="chat-project-context chat-branch-context" style={{ maxWidth: 150 }} onClick={openMenu}>
                  <span>wt/session-memory-reliability</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      {open && anchor && (
        <BranchPanel
          menuRef={menuRef}
          projectRoot={ROOT}
          pos={pos}
          anchor={anchor}
          view="new-worktree"
          branchMenu={loadedMenu}
          branchLoading={false}
          selectedCwd={ROOT}
          newBranch={newBranch}
          worktreeBaseBranch="wt/session-memory-reliability"
          canReveal={false}
          revealLabel=""
          projectRevealError={null}
          topBoundary={getTopbarBoundary}
          maxWidth={panelWidth}
          minWidth={panelMinWidth}
          side="above"
          pinToTop={PIN}
          deferLoadingShape
          onNewBranchChange={setNewBranch}
          onCreateWorktree={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<App />);
