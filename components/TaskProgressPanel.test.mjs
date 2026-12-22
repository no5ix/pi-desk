import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { TaskProgressPanel } = await jiti.import("./TaskProgressPanel.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const panelSource = readFileSync(new URL("./TaskProgressPanel.tsx", import.meta.url), "utf8");
const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

const render = (props) => renderToStaticMarkup(React.createElement(TaskProgressPanel, props));
// A render with a `files` list mounts the extracted file rows, and those rows translate. The
// rows' own tests wrap the provider; the card's do not, because the card itself speaks English.
const renderWithFiles = (props) => renderToStaticMarkup(
  React.createElement(I18nProvider, null, React.createElement(TaskProgressPanel, props)),
);

const planLines = (tasks, title = "Ship the fix") => [JSON.stringify({
  version: 1,
  title,
  tasks,
  updatedAt: 1_700_000_000_000,
})];

const task = (id, status, label = `Task ${id}`) => ({ id, title: label, status });

test("an empty conversation renders the card instead of nothing", () => {
  // The report: the card flashed up while the turn waited for the model (the transient
  // activity phase) and disappeared when the turn settled, because no plan existed.
  // Nothing to show is a state the card paints, never a reason to unmount it.
  const html = render({ lines: [] });
  assert.match(html, /aria-label="Task progress"/);
  assert.match(html, /No plan/);
  assert.match(html, /No plan yet\. During multi-step work the agent keeps its steps here\./);
  assert.ok(html.includes("task-progress-panel"));
});

test("the empty state is read-only and waits for the model to create a plan", () => {
  const html = render({ lines: [], onSavePlan: () => {}, canEditPlan: true });
  assert.match(html, /No plan yet/);
  assert.doesNotMatch(html, /aria-label="Edit plan"/);
  assert.doesNotMatch(html, /aria-label="Add task"/);
  assert.doesNotMatch(html, /aria-label="Save plan"/);
  assert.doesNotMatch(html, /task-progress-editor/);
});

test("a plan renders its rows and the header fraction; the mark is the state, never a word", () => {
  const html = render({
    lines: planLines([
      task("a", "completed", "Read the report"),
      task("b", "in_progress", "Patch the gate"),
      task("c", "blocked", "Wait on the reviewer"),
    ]),
    onSavePlan: () => {},
  });
  assert.match(html, /Ship the fix/);
  assert.match(html, /1\/3/);
  assert.match(html, /Patch the gate/);
  assert.match(html, /1 blocked/);
  // The plan is model-authored: the card is read-only, and the header carries no write control
  // (the manual editor was retired — `canWritePlan` is false in the component).
  assert.doesNotMatch(html, /aria-label="Edit plan"/);
  assert.doesNotMatch(html, /No plan/);
  // No `CURRENT` line: the active task is the row whose dot breathes, and the row itself names
  // the task — a second copy of it above the list restated the list.
  assert.doesNotMatch(html, /CURRENT/);
  // A row's state is the mark. The words stay as its accessible name and its pointer tip, where
  // "Completed" carries meaning a check cannot; painted, they repeat the glyph being looked at.
  assert.match(html, /task-progress-mark is-dot/);
  assert.match(html, /aria-label="In progress"/);
  assert.match(html, /title="In progress"/);
  for (const word of ["Completed", "In progress", "Upcoming", "Blocked"]) {
    assert.doesNotMatch(html, new RegExp(`>${word}<`), `${word} is not painted as a row's status`);
  }
});

test("a plan the run left behind is the current step's two numbers, and the dot never moves on its own", () => {
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix three reports",
      tasks: [
        task("a", "completed", "Investigate root causes"),
        task("b", "in_progress", "Fix the queued prompt row"),
        task("c", "pending", "Run the focused tests"),
      ],
      updatedAt: 1_700_000_000_000,
      stale: { turns: 45, asks: 3 },
    })],
    onSavePlan: () => {},
  });
  // The report this replaces: a 10-step run showed a breathing dot on the last row with rows 2 to 9
  // hollow, and the reader's sentence was "it just skips 2-9 and jumps from the 1st step to the
  // 10th". A dot is never placed on a row the run has not claimed. The numbers the card proved — the
  // turns since the plan moved, and the asks spent — are the current step's own, not a paragraph.
  assert.match(html, /class="task-progress-item-stale" role="img"/);
  assert.match(html, /aria-label="The plan has not moved for 45 turns/);
  assert.match(html, /asked 3 times to move it/);
  // The turns ride on the disc, the asks after them on a speaker, and the order is the reader's:
  // the count, then the times the run was told.
  assert.match(html, /class="task-progress-stale-turns" aria-hidden="true">45<\/span>/);
  assert.match(html, /class="task-progress-stale-asks" aria-hidden="true"><span class="task-progress-stale-asks-glyph">🗣️<\/span>3<\/span>/);
  assert.ok(html.indexOf("task-progress-stale-turns") < html.indexOf("task-progress-stale-asks"));
  // Exactly one badge in the rows, on the row the dot marks — a count pinned to a step the run is
  // not on is the positional guess the dot's rule buried. The folded strip wears the same badge (its
  // own test pins that), so the rows region is the scope of this one.
  const rowsHtml = html.slice(html.indexOf('<li class="task-progress-item'));
  assert.equal(rowsHtml.match(/task-progress-item-stale/g)?.length, 1, "one staleness badge on the active row");
  assert.equal(html.match(/task-progress-item-stale/g)?.length, 2, "the mounted strip carries the same badge, clipped");
  const activeRow = html.split('<li class="task-progress-item').find((row) => row.includes("is-active")) ?? "";
  assert.match(activeRow, /task-progress-item-stale/, "the numbers belong to the active row");
  // The sentence is the badge's tip, never painted prose above the rows: the reader's report was
  // that strip's words, and the two numbers inside them were the only part worth reading.
  assert.doesNotMatch(html, /class="task-progress-stale"/);
  assert.doesNotMatch(html, /a step is marked only when the run says it is/);
  // The dot sits on the row the agent marked in progress, and on one row only.
  assert.equal(html.match(/task-progress-mark is-dot/g)?.length, 1, "the run's dot is on one row only");
  assert.match(html, /class="task-progress-mark is-dot" role="img" aria-label="In progress"/);
  // No positional guess survives anywhere on the card.
  assert.doesNotMatch(html, /is-inferred|inferred from the run/);
  // The badge is a note, never a check: the count is still the run's own.
  assert.match(html, /1\/3/);
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(theme, /\.task-progress-stale-turns \{[\s\S]*?animation: task-progress-dot-breathe/, "the disc breathes on the card's running beat");
  assert.match(theme, /\.task-progress-stale-turns \{[\s\S]*?background: var\(--bg-selected\)/, "a neutral plate, never the stall's danger stripe");
  assert.doesNotMatch(theme, /\.task-progress-stale \{/, "the paragraph plate is gone");
  assert.doesNotMatch(theme, /is-inferred|task-progress-item-inferred/, "the inferred dot and its caption are gone");
});

test("a plan the run keeps current carries no staleness badge", () => {
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix three reports",
      tasks: [task("a", "in_progress", "Investigate root causes"), task("b", "pending", "Run the focused tests")],
      updatedAt: 1_700_000_000_000,
    })],
    onSavePlan: () => {},
  });
  assert.doesNotMatch(html, /task-progress-item-stale/);
  assert.match(html, /class="task-progress-mark is-dot" role="img" aria-label="In progress"/);
});

test("the folded card's current-step strip carries the same staleness badge as the active row", () => {
  // The report: expanded, the active step wore its `77` and its `4` asks; folded, the strip
  // under the band showed the step's words alone — closing the card took the two numbers away.
  // The strip marks the same step the row's dot marks, so it wears the same badge.
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix jitter",
      tasks: [task("a", "completed", "Map the feature"), task("b", "in_progress", "Find the jitter root cause")],
      updatedAt: 1_700_000_000_000,
      stale: { turns: 77, asks: 4 },
    })],
    runActive: true,
    onSavePlan: () => {},
  });
  // The card starts folded, and a run in flight rides the current step under the band.
  assert.match(html, /aria-expanded="false"/);
  const strip = (html.split('<div class="task-progress-current"')[1] ?? "").split("</div>")[0];
  assert.ok(strip, "the folded card shows the current step");
  assert.match(strip, /Find the jitter root cause/);
  assert.match(strip, /class="task-progress-item-stale" role="img"/);
  assert.match(strip, /aria-label="The plan has not moved for 77 turns/);
  assert.match(strip, /class="task-progress-stale-turns" aria-hidden="true">77<\/span>/);
  assert.match(strip, /class="task-progress-stale-asks" aria-hidden="true"><span class="task-progress-stale-asks-glyph">🗣️<\/span>4<\/span>/);
  // One component for both places, so the row and the folded strip never drift apart.
  assert.match(panelSource, /function StalenessBadge\(\{ stale \}: \{ stale: TaskPlanStaleness \}\)/);
  assert.match(panelSource, /\{stale && <StalenessBadge stale=\{stale\} \/>\}/);
  // The strip is the swap's second animated track: mounted while the plan has an active row, opened
  // by a class. Conditional mounting on `!expanded && runActive` removed its ~26px in ONE frame
  // exactly when the rows track began animating — the band dipped and the spacer chased it.
  assert.doesNotMatch(panelSource, /!expanded && runActive && currentStep &&/);
  // The strip opens only under the plan segment: the files panel's tap must not leave a current-step
  // strip breathing under the file rows. Mounting stays mode-blind, as the dip rule above demands.
  assert.match(panelSource, /task-progress-current-fold\$\{!expanded && runActive && mode === "plan" \? " is-open" : ""\}/);
});

test("the row the agent marked in progress is the dotted row, in its own filled disc", () => {
  const html = render({
    lines: planLines([
      task("a", "completed", "Investigate root causes"),
      task("b", "in_progress", "Fix the queued prompt row"),
      task("c", "pending", "Run the focused tests"),
    ]),
    onSavePlan: () => {},
  });
  assert.match(html, /class="task-progress-mark is-dot"/);
  assert.match(html, /aria-label="In progress"/);
  assert.doesNotMatch(html, /is-inferred/);
});

test("delegated agents keep their section, and the dot is the row's state", () => {
  const html = render({
    lines: [],
    subagents: [{
      sessionId: "s1",
      description: "Inspect the gate",
      profile: "explore",
      status: "running",
    }],
  });
  assert.match(html, /SUBAGENTS/);
  assert.match(html, /Inspect the gate/);
  // The header counts the plan, never the agents: a running subagent is the dot on its own
  // row in Delegated agents below, and the app header carries the app-wide count.
  assert.doesNotMatch(html, /\d+ agents? running/);
  assert.match(html, /task-progress-subagent-dot is-running/);
  assert.match(html, /aria-label="Running"/);
  assert.doesNotMatch(html, />Running</);
  assert.doesNotMatch(html, />Completed</);
  // The live phase is the conversation's status line under the composer (`phaseLabel`), never a
  // second list in the card: the card takes no `activity` prop at all.
  assert.doesNotMatch(html, /CURRENT ACTIVITY/);
  // The sections are the content, so the empty-state line stays out of the way.
  assert.doesNotMatch(html, /No plan yet\./);
});

test("the running dots breathe, and the card carries no live-phase stream", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  // One running beat for the card: the active task's dot and a live agent's dot, 1.6s, damped
  // for a reader who asks for no motion.
  assert.match(theme, /\.task-progress-mark\.is-dot::after,[^{]*\{[^}]*task-progress-dot-breathe/, "the row's dot and the strip's disc share the one breathing rule");
  assert.match(theme, /\.task-progress-subagent-dot\.is-running::after,[^{]*\{[^}]*task-progress-dot-breathe/);
  assert.match(theme, /@keyframes task-progress-dot-breathe/);
  // The dot column is the tick column: the disc is centred in the mark's 14px box, so a failed
  // or running agent's title starts at the same x as a ticked row's ("`Diagnose 10s session
  // load` should align vertically with the other rows").
  assert.match(theme, /\.task-progress-subagent-dot \{[^}]*flex: 0 0 14px/, "the dot box keeps the mark's 14px column");
  assert.match(theme, /\.task-progress-subagent-mark \{[^}]*flex: 0 0 14px/, "the tick's box is the same column");
  // The damped pair plus the staleness disc: every breathing thing on the card goes still
  // together in one reduced-motion block.
  assert.match(
    theme,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.task-progress-mark\.is-dot::after,\s*\.task-progress-stale-turns,\s*\.task-progress-subagent-dot::after \{\s*animation: none;/,
  );
  // The two blocks and the stream that fed them are gone from the card; the composer's status
  // line is the one place the running phase is read. The folded card's current-step strip
  // (`.task-progress-current`) is the card's own answer to "what is the run doing", added later
  // and pinned by the folded-strip test below — it is not part of that deleted live-phase pair.
  assert.doesNotMatch(panelSource, /AgentPhase|CURRENT ACTIVITY|task-progress-activity|task-progress-item-status/);
  assert.doesNotMatch(chatWindowSource, /activity=\{agentPhase\}/);
  assert.doesNotMatch(chatWindowSource, /const hasTaskTrackerContent = Boolean\(taskTrackerLines \|\| subagentTasks\.length \|\| agentPhase/);
  assert.match(chatWindowSource, /<WorkingPhaseLabel phase=\{agentPhase\} isCompacting=\{isCompacting\} stall=\{runStall\} t=\{t\} \/>/);
});

test("the stall number is the silence that is happening, not the notice's frozen number", () => {
  // The card's chip counts from the silence's own start, with the announced length as its
  // floor, and the interval belongs to the chip — a per-second tick that re-rendered the
  // card would re-render every task row with it.
  assert.match(panelSource, /function StallDuration\(\{ stall \}: \{ stall: AgentRunStall \}\)/);
  assert.match(panelSource, /useElapsedSince\(stall\.sinceAt\)/);
  assert.match(panelSource, /stalledForMs\(stall, silenceMs\)/);
  assert.match(panelSource, /\{stall && <StallDuration stall=\{stall\} \/>\}/);
  assert.doesNotMatch(panelSource, /durationLabel\(stall\.noProgressMs\)/,
    "nothing paints the notice's frozen number any more");

  // The server render prints the announced length: the ticking hook has not measured on the
  // first paint, and the mirror's floor is what the notice said.
  const html = render({
    lines: [],
    stall: { phase: "waiting_model", noProgressMs: 309_000, sinceAt: Date.now() - 309_000, at: Date.now() },
  });
  assert.match(html, /class="task-progress-stall-duration"/);
  assert.match(html, />5m 9s</);
});

test("the card never unmounts itself on an empty plan", () => {
  // The old early return is what made the card vanish; the visibility rule belongs to
  // the conversation page (`planToolAvailable` in ChatWindow), never to the card.
  assert.doesNotMatch(panelSource, /if \(!plan && subagents\.length === 0 && !activity && !stall\) return null;/);
  assert.doesNotMatch(panelSource, /return null;\n\}\nexport/);
});

test("a started conversation keeps the card; a fresh composer shows no card", () => {
  assert.match(chatWindowSource, /const planToolAvailable = session\?\.relation\?\.kind !== "side" && \(!chatOnly \|\| chatAccess\?\.state\.unlocked === true\);/);
  // `isEmptyNew` is the composer that has never sent a prompt: no work to track, so no card.
  // Once the session has started the card is a fixture: it survives the end of every turn.
  assert.match(chatWindowSource, /const showTaskProgress = hasTaskTrackerContent \|\| \(planToolAvailable && !isEmptyNew\);/);
  assert.match(chatWindowSource, /<ComposerPrepareRow open=\{showTaskProgress \|\| aboveEditorWidgets\.length > 0\}/);
  assert.match(chatWindowSource, /\{showTaskProgress && \(\n              <TaskProgressPanel/);
  // The band opens on plan content, the subagent list, or a started plan-capable conversation — a
  // transient stall rides INSIDE the card and never opens/closes the band (that flicker restarted
  // the row animation mid-gesture).
  assert.match(chatWindowSource, /const hasTaskTrackerContent = Boolean\(taskTrackerLines \|\| subagentTasks\.length\);/);
  assert.doesNotMatch(chatWindowSource, /Boolean\(taskTrackerLines \|\| subagentTasks\.length \|\| runStall\)/);
  // The card is read-only, so the page passes no write affordance at all — the retired
  // `canEditPlan` prop must stay out of the wiring.
  assert.doesNotMatch(chatWindowSource, /canEditPlan/);
  assert.match(chatWindowSource, /runActive=\{sessionBusy\}/);
  // The content-only gate alone is gone: it is the rule that hid the card the moment a turn settled.
  assert.doesNotMatch(chatWindowSource, /\{hasTaskTrackerContent && \(/);
});

test("the card's styles are fork-sheet rules, not a stylesheet a component owns", () => {
  // Every fork rule belongs to app/native-theme.css; the card's rules sat in a component-side
  // sheet, the one shape this project forbids (and a css import a component cannot resolve).
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  for (const name of [
    "task-progress-panel",
    "task-progress-content",
    "task-progress-heading",
    "task-progress-empty",
    "task-progress-empty-copy",
    "task-progress-field",
    "task-progress-field-icon",
    "task-progress-editor-remove",
  ]) {
    assert.ok(theme.includes(`.${name}`), `.${name} is a rule in app/native-theme.css`);
  }
  assert.doesNotMatch(panelSource, /import "\.\/[^"]+\.css";/);
  assert.throws(() => statSync(new URL("./task-progress.css", import.meta.url)));
});

test("expanding and collapsing the task progress panel does not trigger scroll anchoring", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  // The panel animates its height inside the conversation scroller, and may itself become a
  // scrollport for long plans. Neither scroller should compensate its scroll position against
  // rows whose positions are changing on every frame of the fold.
  assert.match(theme, /\.task-progress-panel \{[\s\S]*?overflow-anchor: none;/);
  assert.match(theme, /\.task-progress-content \{\n  overflow-anchor: none;/);
});
test("the fold animates the card's visible height, not the content stacked behind the cap", () => {
  // The fold is `grid-template-rows: 0fr -> 1fr`, and the track interpolates toward the inner
  // box. Unguided, a plan taller than the card animates e.g. 1400px of travel while the card
  // itself is capped at 50dvh: the visible band saturates at the cap about 15ms into the
  // fast-opening easing (expand pops in two frames), and a collapse runs ~90ms of dead zone
  // before the remainder leaves in five coarse steps. The cap therefore belongs on the
  // track's contributor — `.task-progress-body-inner` — so the 220ms moves exactly the height
  // the reader sees, and the content past it scrolls in the open body.
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const panelRule = theme.match(/\.task-progress-panel \{[\s\S]*?\n\}/)?.[0] ?? "";
  // The cap number is viewport-stable: a `dvh` cap on the animating card re-resolves a
  // viewport unit on every frame of the fold and every iOS URL-bar move (WebKit's
  // viewport-unit layout trap). The keyboard variable wins when set; `svh` is the stable
  // fallback (keyboard closed, the normal fold case).
  assert.match(panelRule, /--task-progress-card-max-height: calc\(var\(--app-viewport-height, 100svh\) \* 0\.5\);/);
  assert.match(panelRule, /max-height: var\(--task-progress-card-max-height\);/);
  const bodyRule = theme.match(/\.task-progress-body \{[\s\S]*?\n\}/)?.[0] ?? "";
  // NOT on the grid container: its box sits at the cap the whole animation while the track
  // moves underneath, so the card pops and lags instead of following the 220ms curve.
  assert.doesNotMatch(bodyRule, /max-height/);
  // Anchored at the selector's own line: the unanchored pattern also matches the tail of
  // `.task-progress-body .task-progress-body-inner` (the card's 12px bleed rule), and that block
  // carries no cap — the stale pattern read the bleed rule and called the cap missing.
  const innerRule = theme.match(/(?:^|\n)\.task-progress-body-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(innerRule, /max-height: calc\(var\(--task-progress-card-max-height, calc\(var\(--app-viewport-height, 100svh\) \* 0\.5\)\) - 38px\);/);
  const openInnerRule = theme.match(/\.task-progress-body\.is-open \.task-progress-body-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(openInnerRule, /overflow-y: auto;/);
  assert.match(openInnerRule, /overscroll-behavior: contain;/);
});

test("the band's head is a two-panel strip: the plan and the edited files, icon-only", () => {
  // The report: the card's header glyph is replaced by two buttons — [task progress] [edited
  // files] — the file list's "Names / Content" strip in icon-only form.
  const html = renderWithFiles({
    lines: planLines([task("a", "in_progress", "Patch the gate")]),
    files: [{ filePath: "/repo/a.ts", added: 12, removed: 3 }],
  });
  assert.match(html, /class="task-progress-mode" role="group" aria-label="Card panel"/);
  assert.match(html, /class="task-progress-mode-button task-progress-mode-plan is-active" aria-pressed="true" aria-label="Task progress"/);
  assert.match(html, /class="task-progress-mode-button task-progress-mode-files" aria-pressed="false" aria-label="Edited files"/);
  // Icon-only, as asked: each segment carries the panel's glyph and no words; the words stay the
  // button's accessible name and pointer tip.
  const segments = html.match(/<button[^>]*task-progress-mode-button[\s\S]*?<\/button>/g) ?? [];
  assert.equal(segments.length, 2, "two segments on the band");
  for (const segment of segments) {
    const openTagEnd = segment.indexOf(">");
    const inner = segment.slice(openTagEnd + 1, segment.lastIndexOf("</button>"));
    assert.match(inner, /<svg/, "the segment carries the panel's glyph");
    assert.equal(inner.replace(/<[^>]*>/g, "").trim(), "", "no words painted inside the segment");
  }
});

test("the strip is the file list's Names/Content recipe, and its tap opens the panel it shows", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const stripRule = theme.match(/\.task-progress-mode \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(stripRule, /--task-progress-mode-bg: #d8d8d8;/, "the strip's base plate, the file list's strip at the band's 24px size");
  const buttonRule = theme.match(/\.task-progress-mode-button \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(buttonRule, /border-radius: 0;/, "the seam between the segments stays square, as the strip's");
  assert.match(theme, /\.task-progress-mode-button:first-child \{[\s\S]*?border-top-left-radius: var\(--task-progress-mode-radius\);/, "the outside corners round");
  const activeRule = theme.match(/\.task-progress-mode-button\.is-active \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(activeRule, /background: var\(--tab-plate-hover\);/, "the lit segment wears the hover's own plate — nothing raised, nothing outlined");
  assert.match(activeRule, /color: var\(--text\);/, "and the deeper ink");
  // The tap switches the panel and expands it on the spot — through the fold's own state, so the
  // fold rule's next beat leaves the panel the reader just chose open.
  assert.match(panelSource, /const \[mode, setMode\] = useState<"plan" \| "files">\("plan"\);/);
  const switcher = panelSource.slice(panelSource.indexOf("const switchMode"), panelSource.indexOf("const filesTotals"));
  assert.ok(switcher.length > 0, "switchMode exists");
  assert.match(switcher, /setMode\(next\);/);
  assert.match(switcher, /setFold\(true\);/, "the panel the tap switched to opens immediately");
});

test("both panels live in one card: one section, one width, the swap carries the files track", () => {
  // "their panel's width should be the same, so the switching user experience should be smooth"
  // — the guarantee is structural: the files list is a track of the SAME card's swap, so the
  // card's measure (its cap, its band, its radius) is shared by definition.
  const html = renderWithFiles({ lines: planLines([task("a", "in_progress")]), files: [{ filePath: "/repo/a.ts" }] });
  assert.equal((html.match(/class="task-progress-panel"/g) ?? []).length, 1, "one card, one measure");
  assert.match(html, /class="task-progress-swap"/);
  // The files track is mounted beside the plan rows and inert while the plan segment is lit.
  assert.match(html, /task-progress-body[\s\S]*?inert/);
  const swapBodies = html.slice(html.indexOf("task-progress-swap"));
  assert.ok((swapBodies.match(/task-progress-body[ "]/g) ?? []).length >= 3, "plan rows, folded strip and files ride the same cell");
  // The files rows are the extracted card rows, in the card's own clipped track.
  assert.match(html, /class="turn-files-list-inner"/);
});

test("the chat page hands the card the running turn's files on stable identities", () => {
  assert.match(chatWindowSource, /files=\{liveWrittenFiles\}/);
  assert.match(chatWindowSource, /filesSessionId=\{historySessionId \?\? undefined\}/);
  assert.match(chatWindowSource, /onOpenFile=\{handleOpenWrittenFile\}/);
  assert.match(chatWindowSource, /const handleOpenWrittenFile = useCallback\(/, "the card is memoized; the callback must not move per token");
  // The standalone live card is the fallback only: it renders when the Task Progress card does not.
  assert.match(chatWindowSource, /liveWrittenFiles\.length > 0 && !showTaskProgress/);
});

test("the band reads both panels at once: fraction, progress bar, file count and lines", () => {
  // The ask: "no matter which button is active on the `task progress|edited files` panel, the
  // header should always display the task progress info and the edited files info, the format
  // should be `2/5  [progress bar]  2 files +40 -0`". The segment tap moves the body under the
  // band; it never moves what the band says, so the header is mode-blind by construction.
  const html = renderWithFiles({
    lines: planLines([
      task("a", "completed"),
      task("b", "completed"),
      task("c", "in_progress"),
      task("d", "pending"),
      task("e", "pending"),
    ]),
    files: [
      { filePath: "/repo/measure.mjs", added: 33, removed: 0 },
      { filePath: "/repo/native-theme.css", added: 7, removed: 0 },
    ],
  });
  assert.match(html, /class="task-progress-meter" role="progressbar"/);
  const countIndex = html.indexOf(">2/5<");
  const meterIndex = html.indexOf("task-progress-meter");
  const filesIndex = html.indexOf("2 files");
  const filesStats = html.indexOf("turn-files-added\">+40");
  assert.ok(countIndex > 0 && countIndex < meterIndex, "the fraction leads and the bar draws it: `2/5 [progress bar]`");
  assert.ok(meterIndex < filesIndex, "the bar comes before the files count");
  assert.ok(filesIndex < filesStats, "the lines ride right after the count: `2 files +40 −0`");
  assert.match(html, /class="turn-files-removed">−0</);
  // Mode-blind: no `mode === ... && (<>` gate around a header segment survives — the header is
  // computed once, the strip's tap changes only the body under it.
  assert.equal(panelSource.split('{mode === "files" && (').length - 1, 0, "no files-only header segment is back");
  assert.equal(panelSource.split("{mode === \"plan\" && (").length - 1, 0, "no plan-only header segment is back");
});

test("no files: the band carries the plan's numbers alone, no file words", () => {
  const html = render({ lines: planLines([task("a", "in_progress")]), onSavePlan: () => {} });
  assert.doesNotMatch(html, /1 file/);
  assert.match(html, /0\/1/);
});

test("the files rows rule the card edge to edge, and the first row opens the table under the band", () => {
  // The report: the rows' dividers stopped short of the card's side borders, and a rule stood
  // above the first file. `overflow: hidden` clips at the clipper's own padding-box edge, so a
  // -12px on the row can never reach past the clipping `.turn-files-list-inner` — the bleed
  // lives on the clipping boxes: the body inner and the list inner take the card's 12px column
  // back, the row pays its own 12px padding so the ink stays on the column, and the hairlines
  // land on the card's borders. The first row carries no top rule.
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const innerRule = theme.match(/\.task-progress-body \.task-progress-body-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(innerRule, /margin-inline: -12px;/, "the clipped body bleeds to the card's side borders");
  assert.match(innerRule, /padding-inline: 12px;/, "and the plan panel's ink keeps the card's 12px column");
  const listRule = theme.match(/\.task-progress-body \.turn-files-list-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(listRule, /margin-inline: -12px;/, "the clipped list bleeds edge to edge, so the row hairlines span the card");
  const rowRule = theme.match(/\.task-progress-body \.turn-files-row \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(rowRule, /padding-inline: 12px;/, "the row's ink keeps the card's 12px column");
  assert.match(theme, /\.task-progress-body \.turn-files-list-inner > \.turn-files-row:first-child \{\n  border-top: 0;\n\}/, "no rule above the first file");
});

test("the files panel's cap lands on a whole row, so the last visible row is a whole row", () => {
  // The report: "in the edited file panel above the chat composer, the last row's height should
  // be the same as other rows, now it's obvious smaller". The panel caps at half the viewport
  // less the header, and that number lands between two rows — 384px over 44px rows on a 390x844
  // phone, 412px over 33px rows in a 1440x900 window — so the scrollport's floor sliced the last
  // visible row to 32px and 17px. The fix is arithmetic the row takes part in: the row's box is
  // one declared number, and the files panel's cap rounds DOWN to a multiple of it, so the row
  // the cap would cut is not shown at all. Measured after the fix: 8 rows of 44px on the phone
  // and 12 of 33px on the desktop, every visible row its full height, in Chromium and WebKit.
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  // One number, declared on the root, and the row wears it as its border-box height (the
  // hairline inside it, so the row that opens the table with no top rule is not a pixel shorter
  // than the rows under it). The phone's thumb height is the same variable, not a second rule.
  const rowHeightRule = theme.match(/:root \{[^}]*--turn-files-row-height: 33px;[^}]*\}/)?.[0] ?? "";
  assert.ok(rowHeightRule, "the row's height is one declared number on the root");
  assert.match(theme, /@media \(pointer: coarse\) \{\n  :root \{\n    --turn-files-row-height: 44px;\n  \}\n\}/, "44px on a touch device is the same variable");
  assert.match(theme, /\n\.turn-files-row \{\n  box-sizing: border-box;\n  height: var\(--turn-files-row-height\);\n  border-top: var\(--hairline\) solid var\(--separator\);\n\}/, "the row wears the number, hairline included");
  assert.doesNotMatch(theme, /@media \(pointer: coarse\) \{\n  \.turn-files-row \{\n    min-height: 44px;/, "no looser second height for the same row");
  // The files body's cap: the plain number first (an engine without `round()` keeps the old
  // cap), the rounded one after it.
  const filesCapRule = theme.match(/\.task-progress-body-files \.task-progress-body-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(filesCapRule, "the files body carries its own cap rule");
  assert.match(filesCapRule, /max-height: calc\(var\(--task-progress-card-max-height, calc\(var\(--app-viewport-height, 100svh\) \* 0\.5\)\) - 38px\);/, "the plain cap stays as the fallback");
  assert.match(filesCapRule, /max-height: calc\(round\(down, calc\(var\(--task-progress-card-max-height, calc\(var\(--app-viewport-height, 100svh\) \* 0\.5\)\) - 38px\), var\(--turn-files-row-height\)\)\);/, "and the cap rounds DOWN to a whole row");
  // The plan's own body keeps the plain cap: its rows are their own height.
  const planInnerRule = theme.match(/(?:^|\n)\.task-progress-body-inner \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(planInnerRule, /round\(down/, "the plan panel is not rounded to the file row's number");
  // The rule targets the files body by class, so the component must stamp it on that body.
  const html = renderWithFiles({
    lines: planLines([task("a", "in_progress", "Patch the gate")]),
    files: [{ filePath: "/repo/a.ts", added: 1, removed: 0 }],
  });
  assert.match(html, /class="task-progress-body task-progress-body-files/, "the files body is the one the cap rounds");
  assert.equal((html.match(/task-progress-body-files/g) ?? []).length, 1, "only the files body carries the class: the plan body and the folded strip keep the plain cap");
});
