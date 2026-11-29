import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStableList } from "@/hooks/useStableList";

/**
 * The sidebar's project-root report to the shell, in a real browser.
 *
 * The shell keeps the sidebar's project roots for its own pickers
 * (`onProjectsChange` → `handleProjectsChange` → `availableProjectRoots`). The
 * sidebar's project list is rebuilt in the render body — grouping, archiving and
 * pinning are plain derivations, not memos — so an effect keyed on that list
 * fires after every render of the sidebar, and the sidebar renders whenever the
 * shell does. The report is a `setState` in the shell, the shell's render
 * re-renders the sidebar, the effect reports again: React's
 * "Maximum update depth exceeded".
 *
 * `?mode=fixed` is the shipped shape — the report keyed on `useStableList(...)`,
 * one array while the content is unchanged. `?mode=unfixed` is the shape that
 * looped, keyed on the rebuilt list. The shell is identical in both: a 16ms tick
 * stands for the app's live churn (SSE frames, the elapsed clock, task feeds),
 * and the handler is AppShell's own content compare.
 */
const PROJECTS = ["/repo/branchshift", "/repo/pi-desk", "/repo/tab-to-find"];
const mode = new URLSearchParams(window.location.search).get("mode") === "unfixed" ? "unfixed" : "fixed";

window.__stat = { shellRenders: 0, sidebarRenders: 0, reports: 0 };

/** The sidebar's report, keyed on the content-stable list (the shipped shape). */
function SidebarFixed({ onProjectsChange }) {
  const [projects] = useState(PROJECTS);
  window.__stat.sidebarRenders += 1;
  const activeProjects = projects.map((root) => ({ projectRoot: root }));
  const activeProjectRoots = useStableList(activeProjects.map((group) => group.projectRoot));
  useEffect(() => {
    onProjectsChange(activeProjectRoots);
  }, [activeProjectRoots, onProjectsChange]);
  return <div className="report-roots">{activeProjectRoots.length}</div>;
}

/** The same sidebar keyed on the list its render body rebuilds (the shape that looped). */
function SidebarUnfixed({ onProjectsChange }) {
  const [projects] = useState(PROJECTS);
  window.__stat.sidebarRenders += 1;
  const activeProjects = projects.map((root) => ({ projectRoot: root }));
  useEffect(() => {
    onProjectsChange(activeProjects.map((group) => group.projectRoot));
  }, [activeProjects, onProjectsChange]);
  return <div className="report-roots">{activeProjects.length}</div>;
}

/** The shell: AppShell's state, handler and render churn, verbatim in shape. */
function Shell() {
  const [availableProjectRoots, setAvailableProjectRoots] = useState([]);
  const [tick, setTick] = useState(0);

  const handleProjectsChange = useCallback((projectRoots) => {
    window.__stat.reports += 1;
    setAvailableProjectRoots((previous) => (
      previous.length === projectRoots.length && previous.every((root, index) => root === projectRoots[index])
        ? previous
        : projectRoots
    ));
  }, []);

  useEffect(() => {
    const id = setInterval(() => setTick((value) => value + 1), 16);
    return () => clearInterval(id);
  }, []);

  window.__stat.shellRenders += 1;
  const Sidebar = mode === "unfixed" ? SidebarUnfixed : SidebarFixed;
  return (
    <div className="shell" data-tick={tick} data-roots={availableProjectRoots.length}>
      <Sidebar onProjectsChange={handleProjectsChange} />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Shell />);
