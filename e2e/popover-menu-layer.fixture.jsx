import React from "react";
import { createRoot } from "react-dom/client";
import { TabBar } from "../components/TabBar";
import { AppPopoverMenu } from "../components/AppPopoverMenu";
import { useAnchoredMenu } from "../hooks/useAnchoredMenu";
import { I18nProvider } from "../hooks/useI18n";

/**
 * The two menus the shell anchors outside its own panels, in a layout that
 * repeats the app's: a chat column that clips (`overflow: hidden`) beside a
 * right panel that is `z-index: 100` from 960px up.
 *
 * The `+` is in the tab strip; the project button is in the file panel's own
 * toolbar, the position the `Open Project/Folder` button really has. Both menus
 * are portalled to `document.body`, so they are siblings of these columns and
 * share the page's stacking order. Written in plain JSX: the harness bundles
 * this file as JavaScript, so no type syntax.
 */
function InPanelMenu() {
  const menu = useAnchoredMenu({ minWidth: 260 });
  const items = [
    { id: "open-folder", label: "Open Folder…", onSelect: () => undefined },
    { id: "projects", label: "", heading: "Projects" },
    { id: "project-a", label: "project", title: "/tmp/audit/project", checked: true, onSelect: () => undefined },
    { id: "project-b", label: "worktree", title: "/tmp/audit/worktree", onSelect: () => undefined },
  ];
  return (
    <div
      className="right-panel-container"
      data-testid="right-panel"
      style={{ flex: "0 0 560px", height: "100%", background: "var(--bg-panel)", borderLeft: "1px solid var(--border)" }}
    >
      <div className="context-panel-files-toolbar" data-testid="files-toolbar">
        <button type="button" aria-haspopup="menu" onClick={(event) => menu.toggle(event.currentTarget)}>
          Open Project/Folder
        </button>
      </div>
      <div className="context-panel-files-body" data-testid="files-body">
        <div>project</div>
        <div>src</div>
        <div>package.json</div>
      </div>
      {menu.mounted && menu.pos && (
        <AppPopoverMenu
          menuRef={menu.menuRef}
          pos={menu.pos}
          closing={menu.closing}
          label="Open Project/Folder"
          items={items}
          width={menu.width}
          onClose={menu.close}
        />
      )}
    </div>
  );
}

function App() {
  const tabs = [{ id: "t1", label: "notes.md", filePath: "/tmp/audit/project/notes.md" }];
  return (
    <div className="app-shell-row" style={{ display: "flex", height: "100vh" }}>
      <div
        className="app-main-column"
        data-testid="main-column"
        style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}
      >
        <TabBar
          tabs={tabs}
          activeTabId="t1"
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          openMenuItems={[
            { id: "terminal", label: "Open Terminal", onSelect: () => undefined },
            { id: "new-temp", label: "New Temp File", onSelect: () => undefined },
          ]}
        />
        <div className="chat-column" data-testid="chat-column" style={{ flex: 1 }}>the conversation</div>
      </div>
      <InPanelMenu />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<I18nProvider><App /></I18nProvider>);
