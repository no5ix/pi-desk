import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The Resource Management Dashboard's place in the app, pinned at the seams the app can regress at.
//
// The page is a member of a family: `workspaceView` holds at most one page, the sidebar row is a
// sibling of Artifacts', and the chat stays mounted underneath. The Artifacts page is the shape
// every one of those rules was learned on, so this file reads the wiring the way the Artifacts
// tests read it: the row is the row, the page opens the way the pages open, and leaving the page is
// leaving it.
//
// The second thing it pins is the honesty of the render, which a metric system gets wrong quietly:
// a metric the app does not collect must never print a `0`, the thresholds live in the monitoring
// layer and not in a card, and the page's polling, listeners and in-flight request are released when
// the page is closed — the leak a dashboard with charts in it is famous for.

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const read = (path) => readFileSync(join(root, path), "utf8");

const sidebar = read("components/SessionSidebar.tsx");
const appShell = read("components/AppShell.tsx");
const dashboard = read("components/resources/ResourceDashboard.tsx");
const sidebarRow = read("components/resources/ResourceSidebarRow.tsx");
const cards = read("components/resources/ResourceCards.tsx");
const chart = read("components/resources/ResourceChart.tsx");
const format = read("components/resources/resource-format.ts");
const hook = read("hooks/useResourceMonitor.ts");
const theme = read("app/native-theme.css");

test("the Resource row sits directly under the Artifacts row and is the Artifacts row's shape", () => {
  const rows = sidebar.slice(
    sidebar.indexOf("{onOpenTasks && <TasksSidebarRow"),
    sidebar.indexOf("</div>\n\n      {/* Session search"),
  );
  assert.ok(rows.includes("{onOpenArtifacts && <ArtifactsSidebarRow"), "Artifacts keeps its row");
  assert.ok(rows.includes("{onOpenResource && <ResourceSidebarRow"), "Resource is in the same group");
  assert.ok(
    rows.indexOf("ArtifactsSidebarRow") < rows.indexOf("ResourceSidebarRow"),
    "Resource comes after Artifacts: it is the row below it",
  );
  assert.ok(
    !rows.includes("ScheduledSidebarRow") || rows.indexOf("ScheduledSidebarRow") < rows.indexOf("ResourceSidebarRow"),
    "the order of the page rows is Tasks, Scheduled, Artifacts, Resource",
  );

  // The row reuses the Artifacts row's classes wholesale, so its size, spacing, hover and active
  // ink are the sidebar's, and no new rule is written for it.
  assert.match(sidebarRow, /className=\{`sidebar-header-row sidebar-scheduled-row sidebar-resource-row\$\{active \? " is-active" : ""\}`\}/);
  assert.match(sidebarRow, /aria-current=\{active \? "page" : undefined\}/);
  assert.match(sidebarRow, /title=\{t\("sidebar.resource"\)\}/);
  assert.ok(!/style=\{/.test(sidebarRow), "the row carries no inline style: the sidebar's sheet owns its look");
  assert.ok(
    !/\.sidebar-resource-row\s*\{/.test(theme),
    "no CSS was written for the row: it inherits `.sidebar-header-row` and `.sidebar-scheduled-row.is-active`",
  );
});

test("the Resource page is a workspace view, opened and closed the way the Artifacts page is", () => {
  assert.match(appShell, /type WorkspaceView = "tasks" \| "scheduled" \| "artifacts" \| "resources" \| null;/);
  assert.match(appShell, /value === "tasks" \|\| value === "scheduled" \|\| value === "artifacts" \|\| value === "resources"/);
  assert.match(appShell, /const resourcesOpen = workspaceView === "resources";/);
  assert.match(appShell, /const handleOpenResource = useCallback\(\(\) => openWorkspaceView\("resources"\), \[openWorkspaceView\]\);/);
  assert.match(appShell, /onOpenResource=\{handleOpenResource\}/);
  assert.match(appShell, /resourceOpen=\{resourcesOpen\}/);
  assert.match(appShell, /\{resourcesOpen && <ResourceDashboard onClose=\{handleCloseResource\} \/>\}/);

  // The page is a chunk, like Tasks and Scheduled: Monaco's model registry and the runtime's report
  // are pulled by the reader who opens the page, never by the conversation's bundle.
  assert.match(
    appShell,
    /const ResourceDashboard = dynamic\(\(\) => import\("\.\/resources\/ResourceDashboard"\)\.then\(\(m\) => m\.ResourceDashboard\), \{ ssr: false \}\);/,
  );

  // Closing clears the URL the opener wrote, so a reload does not reopen a page the reader left.
  const close = appShell.slice(appShell.indexOf("const handleCloseResource"), appShell.indexOf("const handleCloseResource") + 700);
  assert.match(close, /setWorkspaceView\(null\)/);
  assert.match(close, /router\.replace\(/);

  // Picking a session leaves every page, this one included — the rule is the shared one, not a copy.
  assert.match(appShell, /if \(!isRestore\) setWorkspaceView\(null\);/);
  assert.match(appShell, /const pageOpen = workspaceView !== null;/);
});

test("a metric the app does not collect never prints a zero", () => {
  // The one mark for "not measured", in an exported constant the formatter, the metric and the
  // uncollected row all read: those are the three places that can disagree, and a zero is one of them.
  assert.match(format, /export const UNAVAILABLE_MARK = "—";/);
  assert.match(cards, /if \(!metric \|\| metric\.value === null\) return UNAVAILABLE_MARK;/);
  assert.match(cards, /if \(metric\.state === "unavailable"\) return UNAVAILABLE_MARK;/);
  assert.match(
    cards,
    /return metric\.state === "estimate" \|\| metric\.state === "partial" \? `\$\{STATE_MARK\[metric\.state\]\} \$\{value\}` : value;/,
    "an estimate is marked as one, in the figure itself",
  );
  assert.match(cards, /unavailable: UNAVAILABLE_MARK,/);
  // The state chip is the app's word, never the protocol enum painted into the UI.
  assert.match(cards, /<span className="res-metric-state">\{t\(`resources\.state\.\$\{metric\.state\}`\)\}<\/span>/);
  // A row form for a fact the app never collects, with its reason.
  assert.match(cards, /export function ResourceUnavailable\(/);
  assert.ok(cards.includes("res-row--missing") && cards.includes("{UNAVAILABLE_MARK}"));
  // A figure the app keeps in megabytes is formatted as megabytes: through the byte formatter a
  // 1024 MB budget read "1.0 KB", a factor-of-a-million wrong figure on the row that names what the
  // pressure valve acts on.
  assert.match(format, /export function formatMegabytes\(megabytes: number \| null \| undefined\): string \{/);
  assert.match(dashboard, /value=\{formatMegabytes\(snapshot\.web\.budgetMb\.value\)\}/);
  assert.doesNotMatch(dashboard, /formatBytes\(snapshot\.web\.budgetMb\.value\)/);
  // The chart draws a gap for a missing sample: a null value ends the path.
  assert.match(chart, /if \(value === null \|\| value === undefined \|\| !Number\.isFinite\(value\) \|\| value < 0\) \{\s*open = false;\s*continue;/);
  assert.match(chart, /const hasData = series\.some\(\(entry\) => entry\.points\.some\(\(value\) => typeof value === "number"/);
  // A figure with no percentage draws no bar at all.
  assert.match(cards, /if \(percent === null \|\| !Number\.isFinite\(percent\)\) \{\s*return <div className="res-bar res-bar--missing" aria-hidden="true" \/>;/);
});

test("the thresholds live in the monitoring layer, and the cards only render the level they are given", () => {
  assert.doesNotMatch(cards, /1024 \* 1024|0\.8|92|80/, "a card holds no byte figure and no band of its own");
  assert.doesNotMatch(dashboard, />= *SYSTEM_|> *WEB_BUDGET|thresholds\.[a-z]+ *\*/, "the page compares nothing to a threshold");
  // The page takes the level from the snapshot's classification, keyed by the metric that tripped.
  assert.match(dashboard, /function levelFor\(snapshot: ResourceSnapshotResponse, prefix: string\): PressureLevel/);
  assert.match(dashboard, /snapshot\.pressure\.reasons\.filter\(\(reason\) => reason\.metric\.startsWith\(prefix\)\)/);
  assert.match(dashboard, /resources\.section\.connections/, "and the banner names the resource that tripped");
  assert.match(dashboard, /reason\.label/);
  assert.match(dashboard, /reason\.detail/);
});

test("the page releases its polling, its listeners and its request when it closes", () => {
  // One timer, created with the page, cleared when the page leaves.
  assert.match(hook, /const timer = setInterval\(/);
  assert.match(hook, /return \(\) => \{\s*mountedRef\.current = false;\s*clearInterval\(timer\);\s*document\.removeEventListener\("visibilitychange", onVisible\);\s*inFlightRef\.current\?\.abort\(\);\s*inFlightRef\.current = null;\s*\};/);
  // A beat never stacks: on HTTP/1.1 the dashboard must not starve the session it is watching.
  assert.match(hook, /if \(inFlightRef\.current\) return;/);
  // A hidden tab asks for nothing; a tab made visible samples at once.
  assert.match(hook, /document\.visibilityState === "hidden"\) return;/);
  // The editor metrics are read once per beat, in the page that owns Monaco's registry.
  assert.match(hook, /setEditors\(readClientEditorMetrics\(\)\)/);
  // A failed beat keeps the last snapshot and says it is stale, rather than emptying the page.
  assert.match(hook, /setState\(age > RESOURCE_STALE_AFTER_MS \? "stale" : "error"\);/);
  // No chart instance exists to leak: the chart is markup, and no observer is registered.
  assert.doesNotMatch(chart, /new ResizeObserver|document\.createElement\("canvas"\)|createElement\("canvas"\)/);
  assert.doesNotMatch(dashboard, /new ResizeObserver|setInterval\(/, "the page opens no second poller and no observer of its own");
});

test("the dashboard reads its numbers from the monitoring layer, not from a copy of them", () => {
  assert.match(dashboard, /from "@\/lib\/resource-monitor\/protocol\.ts"/);
  assert.match(dashboard, /useResourceMonitor\(\)/);
  // The runtime is a separate process: its section is rendered from the runtime's own report, and
  // the page never shows a runtime number as this process's.
  assert.match(dashboard, /snapshot\.runtime\.process\?\.rss/);
  assert.match(dashboard, /resources\.scope\.web/);
  assert.match(dashboard, /resources\.note\.process/);
  // The series are the processes' own counters, kept in separate series.
  assert.match(dashboard, /label: "Next\.js RSS", points: history\.map\(\(point\) => point\.web\?\.rss \?\? null\)/);
  assert.match(dashboard, /label: "Pi runtime RSS", points: history\.map\(\(point\) => point\.runtime\?\.rss \?\? null\)/);
  // A restart breaks the series instead of joining it.
  assert.match(dashboard, /historyPid !== null && snapshot && historyPid !== snapshot\.server\.pid \? snapshot\.server\.startedAt : null/);
});

test("the page's styles are the app's tokens, and no literal appearance is written inline", () => {
  // The app's rule: a `style` prop carries only a value computed at runtime, and its static part
  // lives in a class. Here the whole set of computed values is enumerated, so a literal sneaking in
  // as a `style` value is the failure this pins.
  const allowed = new Set(["top", "left", "width", "stroke", "background"]);
  const styleProps = [];
  for (const source of [dashboard, cards, chart, sidebarRow]) {
    for (const match of source.matchAll(/style=\{\{ *([a-zA-Z]+):/g)) styleProps.push(match[1]);
  }
  assert.ok(styleProps.length > 0, "the page does compute a position, a bar's share and a series ink");
  assert.deepEqual(
    [...new Set(styleProps)].filter((name) => !allowed.has(name)),
    [],
    "a style prop here carries only a measured position, a measured share, or a series token",
  );
  for (const source of [dashboard, cards, chart, sidebarRow]) {
    assert.ok(!/style=\{\{[^}]*(#[0-9a-fA-F]{3,8}\b|"\d+px"|'\d+px')/.test(source), "no literal colour, no literal size");
  }
  // The series inks are token names handed to the style, never colour literals.
  assert.match(chart, /style=\{\{ stroke: line\.color \}\}/);
  assert.match(dashboard, /webRss: "var\(--res-series-web-rss\)"/, "the inks the page passes are the theme's variables");
  // The CSS the page uses exists, and it is token-driven: no literal colour in the dashboard block.
  const block = theme.slice(theme.indexOf("Resource Management Dashboard —"));
  assert.ok(block.length > 2000, "the dashboard has its own section in the fork's sheet");
  const dashboardBlock = block.slice(0, block.indexOf("/* The chart series inks"));
  assert.ok(dashboardBlock.includes("var(--bg-panel)") && dashboardBlock.includes("var(--hairline)"));
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(dashboardBlock), "the section colours itself with the app's tokens, in both themes");
  // The chart's series inks are tokens, declared in the light and the dark block.
  for (const token of ["--res-series-web-rss", "--res-series-web-heap", "--res-series-web-external", "--res-series-runtime-rss", "--res-series-system-used"]) {
    assert.ok((theme.match(/--res-series[a-z-]*:/g) ?? []).length >= 5);
    assert.ok(theme.includes(`${token}:`), `${token} is declared`);
  }
  // Every class the page paints is in the sheet.
  const classes = new Set();
  for (const source of [dashboard, cards, chart, sidebarRow]) {
    for (const match of source.matchAll(/"(res-[a-z0-9-]+)"/g)) classes.add(match[1]);
    for (const match of source.matchAll(/`res-[a-z0-9-]+/g)) classes.add(match[0].replace(/`/, ""));
  }
  const missing = [...classes].filter((name) => !theme.includes(`.${name}`));
  assert.deepEqual(missing, [], "no class is painted without a rule");
});
