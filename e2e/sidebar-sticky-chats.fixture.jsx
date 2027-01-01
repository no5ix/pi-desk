import { createRoot } from "react-dom/client";

/**
 * The sticky Chats header over a tall Projects list, in a real browser.
 *
 * The Chats title row sticks to the tree's bottom (`bottom: 0`, opaque, z-index
 * 1) so project rows slide under it. The scroller carries `padding-bottom: 12px`,
 * and a sticky element is pinned to the PADDING box's bottom: with the band only
 * 26px tall, a project row sliding under it kept painting in that 12px strip
 * below the Chats row (measured in Chromium at every scroll offset: a 30px row
 * straddled the 26px band and its bottom edge showed under it — the user's
 * "the Projects session is displayed below the Chats row"). The band is 38px
 * with a 12px opaque strip; a row is covered the moment it reaches the band.
 */
const SHORT = new URLSearchParams(window.location.search).get("short") === "1";
const PROJECTS = SHORT
  ? [
      { root: "/repo/a", name: "a", sessions: 1 },
      { root: "/repo/b", name: "b", sessions: 1 },
    ]
  : [
      { root: "/repo/a", name: "a", sessions: 10 },
      { root: "/repo/b", name: "b", sessions: 10 },
      { root: "/repo/c", name: "c", sessions: 10 },
    ];
const CHATS = ["chat one", "chat two", "chat three"];

function Fixture() {
  return (
    <div className="sidebar-project-tree" data-testid="tree">
      <div className="sidebar-project-tree-header">
        <span className="sidebar-project-tree-title">Projects</span>
      </div>
      <div className="sidebar-projects-section-body">
        {PROJECTS.map((group) => (
          <div key={group.root} className="sidebar-project-tree-group">
            <div className="sidebar-project-tree-row">
              <span className="sidebar-project-tree-name">{group.name}</span>
            </div>
            <div className="sidebar-project-tree-children">
              {Array.from({ length: group.sessions }, (_, index) => (
                <div key={index} className="session-item" data-sidebar-tree-row>
                  {group.name} session {index + 1}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="sidebar-project-tree-header sidebar-chats-header">
        <span className="sidebar-project-tree-title">Chats (3)</span>
      </div>
      <div className="sidebar-project-tree-children sidebar-chats-list">
        {CHATS.map((title) => (
          <div key={title} className="session-item" data-sidebar-tree-row data-chat>
            {title}
          </div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
