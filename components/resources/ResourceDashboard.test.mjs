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
const architecture = read("components/resources/ResourceArchitecture.tsx");
const sidebarRow = read("components/resources/ResourceSidebarRow.tsx");
const cards = read("components/resources/ResourceCards.tsx");
const chart = read("components/resources/ResourceChart.tsx");
const format = read("components/resources/resource-format.ts");
const hook = read("hooks/useResourceMonitor.ts");
const theme = read("app/native-theme.css");
const i18n = read("lib/i18n/locale-plugins.ts");

test("the Resource row sits directly above the Artifacts row and is the Artifacts row's shape", () => {
  const rows = sidebar.slice(
    sidebar.indexOf("{onOpenTasks && <TasksSidebarRow"),
    sidebar.indexOf("</div>\n\n      {/* Session search"),
  );
  assert.ok(rows.includes("{onOpenArtifacts && <ArtifactsSidebarRow"), "Artifacts keeps its row");
  assert.ok(rows.includes("{onOpenResource && <ResourceSidebarRow"), "Resource is in the same group");
  assert.ok(
    rows.indexOf("ResourceSidebarRow") < rows.indexOf("ArtifactsSidebarRow"),
    "Resource comes before Artifacts: it is the row above it",
  );
  assert.ok(
    !rows.includes("ScheduledSidebarRow") || rows.indexOf("ScheduledSidebarRow") < rows.indexOf("ResourceSidebarRow"),
    "the order of the page rows is Tasks, Scheduled, Resource, Artifacts",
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
  assert.match(appShell, /\{resourcesOpen && <ResourceDashboard \/>\}/);

  // The page owns no Close, exactly like the Artifacts page it is the shape of: its header controls
  // are the page's meters, and leaving a page of this row is the shared rule (picking a conversation,
  // opening another row). A Close that reads as "stop the meters" is the button the reader of the
  // Resource page pressed to make the numbers stand still, and it took the page with it.
  assert.doesNotMatch(appShell, /handleCloseResource/, "the shell has no Close handler for this page");
  assert.doesNotMatch(dashboard, /onClose|resources\.close/, "the page mounts with no closing prop");
  assert.ok(!i18n.includes('"resources.close"'), "and no locale carries the word");

  // The page is a chunk, like Tasks and Scheduled: Monaco's model registry and the runtime's report
  // are pulled by the reader who opens the page, never by the conversation's bundle.
  assert.match(
    appShell,
    /const ResourceDashboard = dynamic\(\(\) => import\("\.\/resources\/ResourceDashboard"\)\.then\(\(m\) => m\.ResourceDashboard\), \{ ssr: false \}\);/,
  );

  // Closing clears the URL the opener wrote, so a reload does not reopen a page the reader left.
  // The rule lives in the shared closers, not in a per-page handler.
  const url = appShell.slice(appShell.indexOf("if (!pageOpenRef.current) {"), appShell.indexOf("if (!pageOpenRef.current) {") + 300);
  assert.match(url, /replaceUrl\(|router\.replace\(/, "closing clears the URL through the shared replace");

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

test("the page releases its polling, its listeners and its requests when it closes", () => {
  // One timer, created with the page, cleared when the page leaves.
  assert.match(hook, /const timer = setInterval\(/);
  assert.match(hook, /return \(\) => \{\s*mountedRef\.current = false;\s*clearInterval\(timer\);\s*document\.removeEventListener\("visibilitychange", onVisible\);/);
  // Both request slots are called off: the snapshot's and the history window's. A page that closed
  // with a request still open answers a beat later into a tree that is not there.
  assert.match(hook, /for \(const controller of \[inFlightRef\.current, historyInFlightRef\.current\]\) \{\s*controller\?\.abort\(\);\s*\}/);
  assert.match(hook, /inFlightRef\.current = null;\s*historyInFlightRef\.current = null;/);
  // Neither request stacks: on HTTP/1.1 the dashboard must not starve the session it is watching.
  assert.match(hook, /if \(inFlightRef\.current\) return;/);
  assert.match(hook, /if \(historyInFlightRef\.current\) return;/);
  // A hidden tab asks for nothing; a tab made visible samples at once.
  assert.match(hook, /document\.visibilityState === "hidden"\) return;/);
  // The editor metrics are read once per beat, in the page that owns Monaco's registry.
  assert.match(hook, /setEditors\(readClientEditorMetrics\(\)\)/);
  // A failed beat keeps the last snapshot and says it is stale, rather than emptying the page.
  assert.match(hook, /setState\(age > RESOURCE_STALE_AFTER_MS \? "stale" : "error"\);/);
  // No chart instance exists to leak: the chart is markup, and no observer is registered.
  assert.doesNotMatch(chart, /new ResizeObserver|document\.createElement\("canvas"\)|createElement\("canvas"\)/);
  // The only observer is the button-width watcher, and its effect disconnects it.
  assert.match(dashboard, /const observer = new ResizeObserver\(publish\);[\s\S]*?return \(\) => observer\.disconnect\(\);/, "the button-width observer releases on unmount");
  assert.doesNotMatch(dashboard, /setInterval\(/, "the page opens no second poller of its own");
});

test("changing the chart range is a window over the history, never a resource sample", () => {
  // The two responsibilities are separate functions: the beat reads the meters, the history read
  // reads a window. The beat never sees the range, so a range change cannot recreate it.
  const beatBody = hook.match(/const beat = useCallback\(async \(options: \{ force\?: boolean \} = \{\}\) => \{[\s\S]*?\}, \[[^\]]*\]\);/)?.[0] ?? "";
  assert.ok(beatBody.length > 0, "the beat is a callback of its own");
  assert.ok(beatBody.includes('/api/resources'), "the beat fetches the snapshot");
  assert.doesNotMatch(beatBody, /history\?range|currentRange|rangeRef/, "the beat knows nothing about the chart's range");
  // The window read is the only place a range reaches the network, and it reads the range from a
  // ref — a dependency on the render's value is what used to rebuild the polling effect on a switch.
  assert.match(hook, /const loadHistory = useCallback\(async \(\) => \{[\s\S]*?\/api\/resources\/history\?range=\$\{rangeRef\.current\}/);
  assert.doesNotMatch(hook, /range=\$\{currentRange\}/);
  // The polling effect depends on the two stable callbacks and on no range: switching a range leaves
  // the interval, its cadence, and the in-flight beat exactly where they were.
  assert.match(hook, /\}, \[beat, loadHistory\]\);/);
  assert.doesNotMatch(hook, /useEffect\(\(\) => \{[\s\S]*?setInterval\([\s\S]*?\}, \[[^\]]*range[^\]]*\]\);/);
  // The range switch asks for a window, abandons the answer for the range the reader left, and never
  // calls the beat. A stopped page asks for nothing: it redraws from the samples it holds.
  const rangeBody = hook.match(/const setRange = useCallback\(\(next: ResourceRangeId\) => \{[\s\S]*?\}, \[[^\]]*\]\);/)?.[0] ?? "";
  assert.ok(rangeBody.length > 0, "setRange is a callback of its own");
  assert.match(rangeBody, /rangeRef\.current = next;/);
  assert.match(rangeBody, /pending\?\.abort\(\);/);
  assert.match(rangeBody, /if \(!pausedRef\.current\) void loadHistory\(\);/);
  assert.doesNotMatch(rangeBody, /\bbeat\(/, "a range change never samples the meters");
  // The newest ask wins: a response for the range the reader left cannot paint over the new one.
  assert.match(hook, /const ask = \+\+historyAskRef\.current;/);
  assert.match(hook, /if \(ask !== historyAskRef\.current\) return;/);
  // The page keeps the server's bound on one response, not the server's ring.
  assert.match(hook, /merged\.length > RESOURCE_HISTORY_MAX_POINTS/);
  // The window the chart was answered with is on screen, so a range that reaches back further than
  // the data says so: a six-hour axis never implies six hours that were never sampled.
  assert.match(dashboard, /className="res-section-foot-window"/);
  assert.match(dashboard, /historyMeta\.windowMs/);
  for (const key of ["resources.section.memory.coverage.full", "resources.section.memory.coverage.partial", "resources.section.caches.noteUnknown"]) {
    assert.equal(i18n.split(`"${key}":`).length - 1, 3, `${key} is in en, zh-CN and zh-TW`);
  }
});

test("the monitoring layer never writes a negative sentinel for a metric it could not read", () => {
  const sampleSource = read("lib/resource-monitor/sample.ts");
  const storeSource = read("lib/resource-monitor/store.ts");
  const historyRoute = read("app/api/resources/history/route.ts");
  assert.doesNotMatch(sampleSource, /:\s*-\d/, "no `-1` stands in for a missing web counter");
  assert.doesNotMatch(storeSource, /sseQueuedBytes: 0|sseConnections: 0/, "a web-only sample carries nulls, not zeros, for the series it did not sample");
  assert.match(storeSource, /sseQueuedBytes: null,/);
  // The response is bounded by the points a chart can draw, not by the ring's depth: a wide window is
  // downsampled, so switching to six hours never ships the whole ring to every open tab.
  assert.match(historyRoute, /RESOURCE_HISTORY_MAX_POINTS/);
  assert.match(storeSource, /export function downsampleResourceHistory\(/);
  assert.match(storeSource, /runtimeSamples: 0/, "the snapshot never carries the runtime's own ring: the store keeps the chart's history");
  // The chart's gap rule reads the null contract: a value that is not a number breaks the line.
  assert.match(chart, /if \(value === null \|\| value === undefined \|\| !Number\.isFinite\(value\) \|\| value < 0\)/);
  assert.match(dashboard, /point\.web\?\.rss \?\? null/);
  assert.match(dashboard, /point\.runtime\?\.rss \?\? null/);
  assert.match(dashboard, /point\.system\?\.used \?\? null/);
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

test("the header's Stop switch stops the polling and keeps the page open", () => {
  // One control, two states, and neither of them closes anything: the switch belongs to the timer.
  assert.match(dashboard, /className="res-button res-button--stop"/);
  assert.match(dashboard, /onClick=\{togglePaused\}/);
  assert.match(dashboard, /aria-pressed=\{paused\}/);
  assert.match(dashboard, /t\(paused \? "resources\.resume" : "resources\.stop"\)/);
  assert.match(dashboard, /ResourceGlyph name=\{paused \? "play" : "pause"\}/);
  // The reading stays on screen and says it was stopped, in the stamp in the header's upper-right
  // corner — and the switch says it too (`aria-pressed`, the pressed plate, the word "Resume"), so the
  // state is legible from the control that set it.
  assert.match(dashboard, /if \(paused\) return \{ label: t\("resources\.freshness\.paused"\), level: "normal" \};/);
  assert.match(theme, /\.res-button--stop\[aria-pressed="true"\] \{/);
  // When the monitor goes silent the scope line under the header says so in the page's own words, and
  // the beat's reason rides on it and on the stamp as the tooltip.
  assert.match(dashboard, /<span className="res-meta-warn" title=\{error \? String\(error\) : undefined\}>\{t\("resources\.scope\.stale"\)\}<\/span>/);
  // The timer's tick and the visible-tab sample answer the switch; the teardown is the page's own and
  // is untouched by it.
  assert.match(hook, /if \(pausedRef\.current\) return;/);
  assert.match(hook, /document\.visibilityState === "visible" && !pausedRef\.current\)/);
  assert.match(hook, /if \(next\) \{[\s\S]*?controller\?\.abort\(\);[\s\S]*?inFlightRef\.current = null;\s*historyInFlightRef\.current = null;\s*\} else \{\s*void beat\(\);/);
  // Stopped, the page still samples when the reader puts a hand on it.
  assert.match(hook, /refresh: \(\) => void beat\(\{ force: true \}\)/);
  // Every locale carries the words of both states.
  for (const key of ["resources.stop", "resources.stop.tip", "resources.resume", "resources.resume.tip", "resources.freshness.paused"]) {
    assert.equal(i18n.split(`"${key}":`).length - 1, 3, `${key} is in en, zh-CN and zh-TW`);
  }
});

test("opening the page never steps its header rows sideways", () => {
  // The page opens short and is long the moment the first sample lands, so a bar that takes layout
  // space would arrive by itself and take its width out of every row. The bar is never allowed to
  // arrive: `overflow-y: scroll` holds its space from the first render. `scrollbar-gutter: stable`
  // is not the answer — the desktop app's WebKit (macOS 27, WebKit 26) answers
  // `CSS.supports("scrollbar-gutter","stable")` with `true`, so an `@supports not` fallback never
  // fires there, and it reserves nothing for a bar the sheet styles with `::-webkit-scrollbar`
  // (measured: the page's content box went 1182px → 1174px at a 1230px window with `stable`, and
  // stayed 1174px in both states with `scroll`).
  assert.match(theme, /\.res-view \{[\s\S]*?overflow-y: scroll;\s*overflow-x: hidden;[\s\S]*?padding: 20px 24px 56px 24px;/);
  assert.doesNotMatch(theme, /--res-gutter/, "the padding-reserved gutter is the mechanism that does not fire in WebKit");
  // The narrow page pads the same box, in the same shorthand, and inherits the same bar.
  assert.match(theme, /\.res-view \{ padding: 16px 12px 48px 12px; \}/);
  // The page paints no title of its own (the top bar and the sidebar's row name it), so the header is
  // the reader's two rows anchored on the page's **left** edge and the reading's stamp in the
  // **upper-right corner**. Left-anchored is the geometry that keeps the rows still: a right-anchored
  // group's left edge is `right − content width`, so every label that changes length ("Sample now" ↔
  // "Sampling…", "Stop" ↔ "Resume", the range's own word) slid the controls beside it. The stamp is the
  // one box that *is* right-anchored: the control block beside it is `flex: 1 1 auto`, so its right edge
  // is the page's padding box and its words grow leftward from a fixed edge, moving nothing. And it is
  // the reading's age, which the reader's own clock cannot say: a backgrounded tab stops polling, and a
  // monitor that stopped answering keeps its last good snapshot on screen as figures that look alive.
  assert.match(theme, /\.res-header-status \{[\s\S]*?flex: 1 1 auto;\s*min-width: 0;\s*\}/);
  assert.match(theme, /\.res-header-status \{ margin-left: 0; width: 100%; align-items: flex-start; \}/);
  assert.match(theme, /\.res-header-row \{[\s\S]*?min-height: var\(--res-header-control-height\);/);
  assert.match(theme, /\.res-range-select \{[\s\S]*?width: calc\(var\(--res-header-button-width\) \* 2\);/);
  // …and that width is **measured, not guessed**: the page observes the Sample button and publishes its
  // border box as the token the sheet doubles, so the select is exactly twice the button. The sheet's
  // `7rem` is only the paint before the measure lands, and the measure is ignored while the button reads
  // "Sampling…" (it is narrower then), so the ratio is the resting one and no control resizes on a click.
  assert.match(dashboard, /ref=\{sampleButtonRef\}/);
  assert.match(dashboard, /style=\{buttonWidth === null \? undefined : \{ "--res-header-button-width": `\$\{buttonWidth\}px` \} as CSSProperties\}/);
  assert.match(dashboard, /const observer = new ResizeObserver\(publish\);/);
  assert.match(dashboard, /if \(refreshingRef\.current\) return;/);
  assert.match(theme, /--res-header-button-width: 7rem;/);
  // The stamp: in the corner, at the controls' height, never squeezed, and still on the corner when the
  // phone stacks the header's boxes. Scoped to the header, because the cards' chips stay content-sized.
  assert.match(dashboard, /<span className=\{`res-chip res-chip--\$\{freshness\.level\}`\} title=\{error \? String\(error\) : undefined\}>/);
  assert.match(theme, /\.res-header \.res-chip \{ flex: 0 0 auto; min-height: var\(--res-header-control-height\); \}/);
  assert.match(theme, /\.res-header \.res-chip \{ margin-left: auto; \}/);
  // The title stays gone, in both directions: no title block in the page, no rule for one in the sheet.
  assert.doesNotMatch(dashboard, /res-header-title|<h2>/);
  assert.doesNotMatch(theme, /\.res-header-title/);
});

test("the page's styles are the app's tokens, and no literal appearance is written inline", () => {
  // The app's rule: a `style` prop carries only a value computed at runtime, and its static part
  // lives in a class. Here the whole set of computed values is enumerated, so a literal sneaking in
  // as a `style` value is the failure this pins.
  const allowed = new Set(["top", "left", "width", "stroke", "background", "paddingLeft"]);
  const styleProps = [];
  for (const source of [dashboard, cards, chart, sidebarRow, architecture]) {
    for (const match of source.matchAll(/style=\{\{ *([a-zA-Z]+):/g)) styleProps.push(match[1]);
  }
  assert.ok(styleProps.length > 0, "the page does compute a position, a bar's share and a series ink");
  assert.deepEqual(
    [...new Set(styleProps)].filter((name) => !allowed.has(name)),
    [],
    "a style prop here carries only a measured position, a measured share, a tree depth, or a series token",
  );
  for (const source of [dashboard, cards, chart, sidebarRow, architecture]) {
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
  // Hex literals are allowed only inside `--res-` token declarations (the theme's
  // own plates); every other colour comes from a token.
  const hexOutsideTokens = dashboardBlock.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[a-z-]+:\s*[^;]*#[0-9a-fA-F]{3,6}[^;]*;/g, "").replace(/[^;]*color-mix[^;]*;/g, "").replace(/border[^;]*#[0-9a-fA-F]{3,6}[^;]*;/g, "").replace(/\.res-arch-node[^\{]*\{[^}]*#[0-9a-fA-F]{3,6}[^}]*\}/g, "");
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(hexOutsideTokens), "the section colours itself with the app's tokens, in both themes");
  // The chart's series inks are tokens, declared in the light and the dark block.
  for (const token of ["--res-series-web-rss", "--res-series-web-heap", "--res-series-web-external", "--res-series-runtime-rss", "--res-series-system-used"]) {
    assert.ok((theme.match(/--res-series[a-z-]*:/g) ?? []).length >= 5);
    assert.ok(theme.includes(`${token}:`), `${token} is declared`);
  }
  // Every class the page paints is in the sheet.
  const classes = new Set();
  for (const source of [dashboard, cards, chart, sidebarRow, architecture]) {
    for (const match of source.matchAll(/"(res-[a-z0-9-]+)"/g)) classes.add(match[1]);
    for (const match of source.matchAll(/`res-[a-z0-9-]+/g)) classes.add(match[0].replace(/`/, ""));
  }
  const missing = [...classes].filter((name) => !theme.includes(`.${name}`));
  assert.deepEqual(missing, [], "no class is painted without a rule");
});

test("the architecture section draws processes, services and the sandbox honestly", () => {
  // The section is mounted from the snapshot's process tree, and only from it.
  assert.match(dashboard, /snapshot\.processes \? \(/);
  assert.match(dashboard, /<ResourceArchitecture section=\{snapshot\.processes\} \/>/);

  // A pid nobody read prints the em-dash, never a number: the one mark, in the one helper.
  assert.match(architecture, /return pid === null \? UNAVAILABLE_MARK : `\$\{pid\}`;/);
  // Services are chips, not boxes: the component never prints a pid for a service.
  const serviceBlock = architecture.slice(architecture.indexOf("function ServiceChips"), architecture.indexOf("function NodeCard"));
  assert.ok(!/pid/i.test(serviceBlock), "the service chips carry names and counts, never a pid");
  // The sandbox zone is chosen from the data, not from a wish: strict paints the Seatbelt label,
  // anything else paints "no OS sandbox here". The label comes from i18n keys, and both exist.
  assert.match(architecture, /seatbelt \? t\("resources\.arch\.zone\.sandbox"\) : t\("resources\.arch\.zone\.nosandbox"\)/);
  // CPU sources stay distinguishable: the hover names the source of every process figure.
  assert.match(architecture, /title=\{`\$\{node\.cpu\.source\}\$\{node\.cpu\.note \? ` · \$\{node\.cpu\.note\}` : ""\}`\}/);
  // The section opens no timer, no fetch, no observer of its own: it renders from the page's
  // single polling hook, and its only state is which rows the reader expanded.
  assert.doesNotMatch(architecture, /setInterval|setTimeout|fetch\(|new ResizeObserver|new EventSource/);
  assert.match(architecture, /const \[expanded, setExpanded\] = useState<Set<string>>\(\(\) => new Set\(\["runtime", "launcher"\]\)\)/);
  assert.match(architecture, /const shownRows = useMemo\(\(\) => visibleRows\(rows, expanded\), \[rows, expanded\]\)/);
  // The expander is a real disclosure control.
  assert.match(architecture, /aria-expanded=\{open\}/);
  // Every translated sentence exists in all three locales, including the dynamic families
  // (roles, statuses, sandboxes, services) the component keys by name.
  for (const key of [
    "resources.section.architecture", "resources.section.architecture.note",
    "resources.arch.legend.process", "resources.arch.legend.service", "resources.arch.legend.sandbox", "resources.arch.legend.rpc",
    "resources.arch.zone.sandbox", "resources.arch.zone.nosandbox", "resources.arch.zone.note",
    "resources.arch.executors-title", "resources.arch.executors-empty", "resources.arch.children-title", "resources.arch.children-empty",
    "resources.lifecycle.title", "resources.lifecycle.note", "resources.isolation.title",
    "resources.isolation.platform", "resources.totals.note", "resources.tree.endpoint", "resources.tree.cpu.tip",
  ]) {
    assert.equal(i18n.split(`"${key}":`).length - 1, 3, `${key} is in en, zh-CN and zh-TW`);
  }
  for (const family of ["resources.role.", "resources.status.", "resources.service."]) {
    assert.ok(architecture.includes(`\`${family}`), `${family} is keyed by name in the component`);
    const familyCount = (i18n.match(new RegExp(`"${family.replace(/\./g, "\\.")}`, "g")) ?? []).length;
    assert.ok(familyCount >= 6 * 3, `${family} keys are in all three locales`);
  }
  // The sandbox family is exactly the SandboxScope union: every scope the
  // process tree can print has its label in all three locales, and no scope
  // the tree no longer prints carries a key (the runtime worker is unsandboxed).
  assert.ok(architecture.includes("`resources.sandbox.${"), "the sandbox family is keyed by name in the component");
  const protocol = read("lib/resource-monitor/protocol.ts");
  const scopeUnion = protocol.match(/export type SandboxScope = ([^;]+);/);
  assert.ok(scopeUnion, "the SandboxScope union is declared in the protocol");
  const scopes = scopeUnion[1].split("|").map((part) => part.trim().replace(/"/g, "")).filter(Boolean);
  assert.ok(scopes.length >= 4, "the SandboxScope union names the scopes the tree prints");
  for (const scope of scopes) {
    assert.equal(i18n.split(`"resources.sandbox.${scope}":`).length - 1, 3, `resources.sandbox.${scope} is in en, zh-CN and zh-TW`);
  }
  assert.ok(!i18n.includes(`"resources.sandbox.seatbelt-worker"`), "no label for a scope the tree no longer prints (the runtime worker is unsandboxed)");
  // The tree's ppid column folds on a phone, and the totals grid stacks: the mobile rules exist.
  assert.match(theme, /\.res-tree-head \.res-tree-col--ppid,\n  \.res-tree-row \.res-tree-col--ppid \{ display: none; \}/);
});
