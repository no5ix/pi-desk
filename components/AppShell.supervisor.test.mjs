import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The conversation header's **supervisor switch**: the dot in front of the session title.
//
// What this file pins is the shape the user asked for and the rules the answer depends on:
//   - the dot is **before** the session title and on the **title's own row** (`.app-topbar-title-line`),
//     never centred in the header band; it is for a conversation and nothing else — and a conversation
//     includes the **new session page**, where no prompt has been sent and there is no id yet; there the
//     dot is **clickable** and switches the browser's standing choice for the conversation about to be
//     born, which `/api/agent/new` writes into the server's record with the id it mints;
//   - the ink the dot paints is the composer's **Send disc's background**, in every state of the row
//     and on every device (`--composer-send-ink` in `app/native-theme.css`);
//   - it is a real button, and its **default is on** (on is the absence of a record);
//   - its ink is the file header's live-sync dot's ink (`--success`), not a colour of its own;
//   - its box is the **session title's own height** (`--fs-small`, the token the title's
//     `font-size` uses), while the **hit box** stays a target a thumb can hit; on a **pointer** the
//     ink is a pixel under that height and stands on the **project glyph's** column in the row under
//     it (the dot's size and the name's row shift are one equation, pinned below);
//   - the state is the server's and per conversation, and it reaches the announcer
//     (`lib/task-completion-server.ts`) that it controls;
//   - the dot is **settled by the server, and painted at once**: a flip takes the target's ink in the
//     frame the click lands (no neutral colour between the two, no crossfade) and breathes while the
//     write is open (`data-saving`); a record not read yet paints no ink, and a flip that never reached
//     the server rolls back to the record and wears `data-failed` — the ink the reader sees is the
//     state the runtime's supervisor will read, and the dot's box never wears a hover plate.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const switchSource = readFileSync(new URL("./TopbarSupervisorSwitch.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hookSource = readFileSync(new URL("../hooks/useConversationSupervisor.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const storeSource = readFileSync(new URL("../hooks/useSessionUiState.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const agentSessionSource = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const prefSource = readFileSync(new URL("../lib/new-session-supervisor.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const prefsSource = readFileSync(new URL("../lib/app-prefs.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const routeSource = readFileSync(new URL("../app/api/agent/new/route.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const sharedSource = readFileSync(new URL("../lib/session-ui-state-shared.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const announcer = readFileSync(new URL("../lib/task-completion-server.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const locales = readFileSync(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const block = (selector) => {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} is styled in app/native-theme.css`);
  return css.slice(start, css.indexOf("\n}", start) + 2);
};

test("the dot is the header's first thing in front of the session title, for a conversation only", () => {
  assert.match(appShell, /import \{ TopbarSupervisorSwitch \} from "\.\/TopbarSupervisorSwitch";/);
  const at = appShell.indexOf("<TopbarSupervisorSwitch");
  assert.ok(at > 0, "the header renders the switch");
  const titleAt = appShell.indexOf('<div className="app-topbar-title">');
  const lineAt = appShell.indexOf('<span className="app-topbar-title-line">');
  const titleTextMatch = /<span\s+title=\{topBarTitle\}/.exec(appShell.slice(lineAt));
  const titleTextAt = titleTextMatch ? lineAt + titleTextMatch.index : -1;
  assert.ok(lineAt > titleAt, "the title block opens with the title's own row");
  assert.ok(at > lineAt && at < titleTextAt, "the dot leads the name **on the name's own line**, never after it");
  assert.ok(!/<TopbarSupervisorSwitch[\s\S]*?<div className="app-topbar-title">/.test(appShell),
    "the switch is never a child of the bar's row: placed outside the title block, the bar's `align-items: center` centres it in the band, and the dot stops belonging to the session name");
  const gate = appShell.slice(appShell.lastIndexOf("\n", appShell.lastIndexOf("{", at)) , at);
  assert.match(gate, /showChat && !pageOpen &&/,
    "it appears for a conversation: the open one, and the new-session page the reader has not sent a first prompt from (supervision is on by default, so the dot says the default the conversation is born with); a page (Settings, Artifacts, Scheduled) has no conversation to supervise");
  assert.ok(!/selectedSession !== null/.test(gate),
    "the dot is not gated on a session that already exists: a new session has no id, and the reader asked to see the dot before the first prompt");
  assert.match(appShell.slice(at, at + 160), /sessionId=\{selectedSession\?\.id \?\? null\}/,
    "the switch belongs to the conversation whose name it leads, and is told `null` for the conversation that has not started");
  assert.match(appShell.slice(at, at + 260), /newSessionDraftKey=\{newSessionDraftKey\}/,
    "and it is told the page's fresh composer key: the standing choice for a conversation with no id belongs to that composer's saved draft, so a page opened with no saved prompt and no attachment is on");
});

test("the new session's dot shows, and its ink paints the composer's Send on every device", () => {
  assert.match(switchSource, /export function TopbarSupervisorSwitch\(\{\n\s*sessionId,\n\s*newSessionDraftKey = null,\n\}: \{ sessionId: string \| null; newSessionDraftKey\?: string \| null \}\)/,
    "the dot is rendered for a conversation that has no id yet, and is told the fresh composer whose standing choice it reads");
  assert.ok(!/\bdisabled=/.test(switchSource),
    "the dot is never inert: a reader who switched the supervisor off does not want to start a supervised conversation just because no prompt has been sent yet — the new-session page's click writes the browser's standing choice");
  assert.match(switchSource, /const ink = failed \? "failed" : !synced \? "pending" : on \? "on" : "off";/,
    "the published ink is the ink the sheet's cascade actually paints (failed over the not-yet-read record over the record): a flip in flight publishes the state it asked for, so the Send disc changes colour with the dot in the same frame");
  assert.match(switchSource, /document\.documentElement\.dataset\.supervisor = ink;/,
    "the ink is published on the document root, so every composer reads one state: the dock's card, the row's edit card, the quote dialog's compact box, a side chat — some are portalled, so an ancestor of the composer is not enough");
  assert.match(switchSource, /delete document\.documentElement\.dataset\.supervisor;/, "a dot that leaves the page stops publishing");

  // The disc's ink is the dot's ink, token for token: the supervision yellow, the dot's faded off ink,
  // the blank of a record not read yet, the "this did not go through" ink.
  assert.match(block(':root[data-supervisor="on"]'), /--composer-send-ink: var\(--supervisor-on-ink\);/,
    "the disc wears the supervision yellow when the conversation is watched — the dot's own ink, token for token")
;
  assert.match(block(':root[data-supervisor="on"]'), /--composer-send-glyph-ink: var\(--supervisor-on-glyph-ink\);/,
    "and the glyph on that light fill takes the palette's dark olive, not the accent's white");
  assert.match(block(':root[data-supervisor="off"]'), /--composer-send-ink: var\(--supervisor-off-ink\);/,
    "the disc wears the dot's faded off ink: one off ink for both surfaces, never two rules that drift");
  const neutral = css.slice(css.indexOf(':root[data-supervisor="pending"],'));
  assert.ok(neutral.startsWith(':root[data-supervisor="pending"],\n:root[data-supervisor="saving"] {'),
    "the record not read and a flip the app stopped publishing share one neutral rule on the disc (the dot paints nothing while it reads, and paints the target at once while it writes)");
  assert.match(neutral, /--composer-send-ink: var\(--border\);/,
    "the disc cannot wear the ink of a state the app has not read, so it stays neutral there");
  assert.match(block(':root[data-supervisor="failed"]'), /--composer-send-ink: var\(--warning\);/);

  const discStart = css.indexOf("\n:root[data-supervisor] :is(.native-primary-button.composer-send-button");
  assert.ok(discStart >= 0, "the Send disc takes the supervisor's ink");
  const disc = css.slice(discStart, css.indexOf("\n}", discStart) + 2);
  assert.match(disc, /background: var\(--composer-send-ink\);/);
  assert.match(disc, /color: var\(--composer-send-glyph-ink\);/,
    "the glyph takes its own per-state ink, so it stays readable on the ink it wears — a light yellow fill needs a dark glyph");
  assert.match(disc, /:hover:not\(:disabled\)/, "hover never takes the disc off the supervisor's colour");
  assert.match(disc, /\):disabled/, "nor does the disabled disc — the running Stop, the queue and a blocked send all keep the same background");
  assert.ok(!/@media/.test(disc), "no media query in the rule: the ink is the same on a phone and a desktop");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(disc), "no literal colour in the disc's rule");
});

test("the switch is a dot button whose default is on", () => {
  assert.match(switchSource, /<button\n\s*type="button"\n\s*className="app-topbar-supervisor"/, "a real <button>, styled by a class");
  assert.match(switchSource, /aria-pressed=\{on\}/, "a toggle announces its state; the accessible name does not repeat it");
  assert.match(switchSource, /aria-label=\{t\("topbar\.supervisor"\)\}/, "an icon-only control names itself");
  assert.match(switchSource, /title=\{t\(saving[\s\S]*?"topbar\.supervisorSaving"[\s\S]*?"topbar\.supervisorFailed"[\s\S]*?sessionId === null[\s\S]*?"topbar\.supervisorNewOn" : "topbar\.supervisorNewOff"[\s\S]*?"topbar\.supervisorOn" : "topbar\.supervisorOff"\)\}/,
    "the tip says which state the dot is in — the four of a live conversation, the two in-between ones, and the pair that says the choice is for the conversation about to start");
  assert.ok(!/style=\{\{/.test(switchSource), "no inline style: the sheet owns the dot");
  // On is the absence of a record, and the dot says so before the server has answered. The dot's own
  // answer lives in the store's hook, so the ink and the flip read one definition and not two: a
  // component that recomputed `on` is how the two drift and the dot starts lying about its own state.
  assert.match(hookSource, /const on = enabled && synced;/);
  assert.match(switchSource, /\{ on, synced, saving, failed, toggle \} = useConversationSupervisor\(sessionId, newSessionDraftKey\)/,
    "the component reads the dot's state, it never recomputes it");
  assert.match(hookSource, /supervisor: !on/,
    "the flip is the inverse of what the dot shows, so an unread record cannot choose the mute for the reader");
  assert.match(hookSource, /conversationSupervisorEnabled\(state, sessionId\)/);
  assert.match(sharedSource, /return entry\?\.supervisor !== false;/, "a session nobody switched off is supervised");
  assert.match(switchSource, /const pending = !synced \|\| saving;/,
    "a state not yet read, and a flip not yet answered, are both 'not settled' for the dot's box");
  assert.match(switchSource, /data-pending=\{pending \? "true" : undefined\}/,
    "before the state is read the dot paints no ink, so a silenced conversation never flashes supervision yellow on reload");
  assert.match(switchSource, /data-saving=\{saving \? "true" : undefined\}/);
  assert.match(switchSource, /data-failed=\{failed \? "true" : undefined\}/);
  assert.match(switchSource, /aria-busy=\{saving \|\| undefined\}/, "the in-flight flip is announced to a screen reader too");
});

test("the dot's ink is the state the supervisor reads, and a flip changes it in one frame", () => {
  // The switch decides what the **runtime** does at a run's end, so the ink is a claim about the
  // server's record. The claim is made the moment the click lands — the target's ink, painted at once —
  // and the report names the in-between colour: "it changes to black and then yellow and then gray,
  // which is weird". So nothing paints an ink between the two states: no neutral fill during the write,
  // and no crossfade sweeping the halo's own yellow out.
  const pending = block(".app-topbar-supervisor[data-pending=\"true\"]:not([data-saving=\"true\"])::before");
  assert.match(pending, /background: transparent;/, "a state not yet read paints no ink, so a silenced conversation never flashes supervision yellow on reload");
  assert.match(pending, /:not\(\[data-saving="true"\]\)/, "and the not-yet-read ink never swallows a flip in flight, which sets data-pending too");
  const saving = block(".app-topbar-supervisor[data-saving=\"true\"]::before");
  assert.ok(!/background:/.test(saving), "a flip in flight paints the state it asked for — never a neutral colour between the two");
  assert.match(saving, /animation: supervisor-dot-save-pulse/, "the open write is the breath, in that same ink");
  const dot = block(".app-topbar-supervisor::before");
  assert.ok(!/transition:/.test(dot), "no crossfade on the ink: the click goes from the active colour to the final one in one frame");
  const box = block(".app-topbar-supervisor");
  assert.match(box, /background: none;/, "the dot's box carries no fill of its own");
  assert.ok(!/transition:/.test(box), "…and never animates one");
  assert.ok(!css.includes(".app-topbar-supervisor:hover"),
    "the box never lights: a wash around a 12px dot is the grey disc the reader asked to remove");
  const focus = block(".app-topbar-supervisor:focus-visible");
  assert.ok(!/background:/.test(focus), "focus is a ring, not a plate");
  const failed = block(".app-topbar-supervisor[data-failed=\"true\"]::before");
  assert.match(failed, /background: var\(--warning\);/, "a flip that did not land is the app's 'this did not go through' ink");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(saving + failed), "no literal colour in the dot's rules");
  assert.match(css, /@keyframes supervisor-dot-save-pulse \{[\s\S]*?opacity: 0\.35;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n\s*\.app-topbar-supervisor\[data-saving="true"\]::before \{\n\s*animation: none;/,
    "a reduced-motion reader gets the same information without the breath");
  assert.ok(css.indexOf('.app-topbar-supervisor[data-failed="true"]::before {') > css.indexOf('.app-topbar-supervisor[aria-pressed="true"]::before {'),
    "a failed flip is painted over the pressed state: the dot cannot claim a supervision the server refused");
});

test("the dot's on ink is the asked-for supervision yellow, in the live-sync halo", () => {
  // The file header's live-sync dot is the app's "this is live" mark and keeps its green; the
  // supervisor is the app's "this conversation is watched" mark, and its lit colour is an
  // asked-for yellow of its own, painted in the live-sync dot's halo.
  const live = block(".file-viewer-live-status.is-live .file-viewer-live-indicator");
  assert.match(live, /background: var\(--success\);/, "the live dot keeps the live-sync green");
  const on = css.match(/\.app-topbar-supervisor\[aria-pressed="true"\]::before \{[\s\S]*?\n\}/);
  assert.ok(on, "the on state is a named rule");
  assert.match(on[0], /background: var\(--supervisor-on-ink\);/, "the lit dot paints one named token, so the composer's Send disc takes the same colour by construction");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(on[0]), "no literal colour in the dot's rule");
  const base = block(".app-topbar-supervisor::before");
  assert.match(base, /background: var\(--supervisor-off-ink\);/, "off is the live indicator's neutral ink, so the switch reads as a state");
  // Off is that ink **40% shallower**, mixed from the theme's own token, and declared once so the dot
  // and the composer's Send disc fade together in every theme.
  const offInkStart = css.indexOf("\n:root {\n  --supervisor-off-ink:");
  const offInk = css.slice(offInkStart, css.indexOf("\n}", offInkStart) + 2);
  assert.ok(offInk.length > 2, "the off ink is one named token in the sheet");
  assert.match(offInk, /--supervisor-off-ink: color-mix\(in srgb, var\(--text-dim\) 60%, transparent\);/,
    "the neutral ink at 60% — 40% shallower — and nothing else");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(base + offInk), "no literal colour in the off ink's rules");
});

test("the dot is the session title's height, and the button stays a target", () => {
  const title = block(".app-topbar-title > span");
  assert.match(title, /font-size: var\(--fs-small\);/, "the title's height is --fs-small");
  const line = block(".app-topbar-title-line");
  assert.match(line, /display: flex;\n  align-items: center;/,
    "the dot shares the session name's row, so it is centred on the name's text and not on the band's centre");

  const box = block(".app-topbar-supervisor");
  assert.match(box, /font-size: var\(--fs-small\);/, "the button takes the title's own font-size, so the dot is one em of the title");
  assert.match(box, /margin: -5px 0;/,
    "the 24px hit box is centred on the title's line and gives its own padding back to the row, so it never grows the name's line");
  const dot = block(".app-topbar-supervisor::before");
  assert.match(dot, /width: 1em;\n  height: 1em;/, "the dot's box is the title's height, in the title's own unit");
  assert.match(dot, /border-radius: 50%;/);
  assert.ok(!/width: \d+px|height: \d+px/.test(dot), "the dot takes no pixel size of its own; it follows the title");

  const target = box.match(/width: (\d+)px;\n  height: \d+px;/);
  assert.ok(target, "the button names its hit box");
  assert.ok(Number(target[1]) >= 24, `a 12px dot is not a target (got ${target[1]}px)`);
  assert.match(box, /flex: 0 0 auto;/, "the row never squeezes the dot");
  const thumb = css.match(/@media \(pointer: coarse\) \{\n\s*\.app-topbar-supervisor \{[\s\S]*?\n  \}\n\}/);
  assert.ok(thumb, "a finger's tier grows the hit box, not the ink");
  assert.ok(Number(thumb[0].match(/width: (\d+)px/)[1]) >= 40, thumb[0]);
  assert.match(thumb[0], /margin: -13px 0;/, "the thumb's 40px box stays on the title's line, so the header stays two lines tall");
});

test("on a pointer the dot's ink stands on the project glyph's column", () => {
  // The dot is **right-aligned** in its 24px hit box, so the ink's left edge is the box's right edge
  // less the dot, and the box's left edge is the title column's left edge plus the name's row shift.
  // The project glyph's left edge is that same column plus the project row's own indent plus the
  // chip's horizontal padding. The promise is pinned as an equation over the sheet's own numbers, not
  // as four literals: the reader's "make it a little bit bigger" moves the dot, and the row's shift
  // has to move with it or the ink slides off the glyph's column.
  const fsSmall = Number(css.match(/\n  --fs-small: (\d+)px;/)[1]);
  const boxWidth = Number(block(".app-topbar-supervisor").match(/width: (\d+)px;/)[1]);
  const fine = css.match(/@media \(pointer: fine\) \{[\s\S]*?\n\}/);
  assert.ok(fine, "a pointer's tier styles the dot");
  const step = Number(fine[0].match(/\.app-topbar-supervisor \{[\s\S]*?font-size: calc\(var\(--fs-small\) - (\d+)px\);/)[1]);
  const dot = fsSmall - step;
  assert.ok(step >= 1 && step <= 2, `the pointer's dot is a small step under the ${fsSmall}px title, not a size of its own (${step}px)`);
  const rowShift = Number(fine[0].match(/\.app-topbar-title-line \{[\s\S]*?margin-left: (-\d+)px;/)[1]);
  const indent = Number(block(".app-topbar-title > .app-topbar-subtitle-row").match(/padding-left: (\d+)px;/)[1]);
  const chipRule = css.slice(css.indexOf(".app-topbar-project-hit,\n.app-topbar-branch-hit,\n.app-topbar-evaluator-hit,\n.app-topbar-context-hit {"));
  assert.ok(chipRule.length > 0, "the row's chips name their own padding");
  const chipPad = Number(chipRule.slice(0, chipRule.indexOf("\n}")).match(/padding: 1px (\d+)px;/)[1]);
  const glyphLeft = indent + chipPad;
  const inkLeft = rowShift + boxWidth - dot;
  assert.equal(inkLeft, glyphLeft,
    `the dot's ink and the folder glyph below it start on one vertical line (ink at column+${inkLeft}, glyph at column+${glyphLeft})`);

  // Sidebar closed: the row keeps the protective `-1px` (the dot's box must stay 5px clear of the
  // sidebar's reopen plate), so the alignment is paid **inside** the box and the hit box never moves.
  const closedShift = Number(block(".app-topbar:has(> .native-icon-button) .app-topbar-title-line").match(/margin-left: (-\d+)px;/)[1]);
  const closedPad = Number(fine[0].match(/\.app-topbar:has\(> \.native-icon-button\) \.app-topbar-supervisor \{[\s\S]*?padding-right: (\d+)px;/)[1]);
  assert.ok(closedShift > rowShift, "the closed-sidebar row's shift stays protective, so its hit box stays clear of the reopen plate");
  assert.equal(closedShift + boxWidth - closedPad - dot, glyphLeft,
    `the closed-sidebar ink is moved inside the box onto the same line (ink at column+${closedShift + boxWidth - closedPad - dot}, glyph at column+${glyphLeft})`);

  const coarse = css.match(/@media \(pointer: coarse\) \{\n\s*\.app-topbar-supervisor \{[\s\S]*?\n  \}\n\}/);
  assert.ok(coarse, "a finger's tier");
  assert.ok(!/font-size/.test(coarse[0]),
    "under a thumb the ink keeps the title's height — the phone's tier is untouched, and the request was a desktop's");
});

test("the state is the server's, per conversation, one stream carries its news, and every request is bounded", () => {
  assert.match(hookSource, /useSessionUiState\(\)/, "the sidebar's own state store: pins and the supervisor dot are one implementation");
  assert.match(hookSource, /action: "set-supervisor"/);
  assert.match(hookSource, /subscribeAppEvent\("running"/, "a new panel's news is a topic on the browser's one shared stream");
  assert.ok(!/new EventSource|openSharedEventStream/.test(hookSource), "never a stream of this dot's own");
  assert.match(hookSource, /setFailed\(!ok\)/, "a flip the server did not accept is reported, not swallowed");
  assert.match(sharedSource, /\| \{ action: "set-supervisor"; ids: string\[\]; supervisor: boolean \}/);
  // The switch reaches the thing it controls: the server's own announcer — but only for a
  // dialog push. A finished run always announces, whatever the switch says.
  assert.match(announcer, /if \(!env\.supervisorEnabled\(sessionId\)\) \{\n\s*skipAnnouncement\("supervisor-off", sessionId, [^\n]*\n\s*return \{ skipped: "supervisor-off"/);
  assert.equal(announcer.split('skipped: "supervisor-off"').length - 1, 1, "only an attention push is gated; a finished run is not");
  assert.doesNotMatch(announcer.slice(announcer.indexOf("async function announceFinishedRun"), announcer.indexOf("export async function quietTick")), /supervisorEnabled/, "announceFinishedRun never consults the supervisor switch");
  // And the write that carries the flip is bounded: a request queued behind the page's long-lived
  // streams inside the browser has no server to time it out, and an unbounded one leaves the dot green
  // over a record the runtime never received.
  assert.match(storeSource, /export const SESSION_UI_STATE_REQUEST_TIMEOUT_MS = [\d_]+;/);
  assert.match(storeSource, /fetchWithDeadline\(SESSION_UI_STATE_URL, timeoutMs, \{ cache: "no-store" \}\)/, "the read is bounded");
  assert.match(storeSource, /fetchWithDeadline\(SESSION_UI_STATE_URL, timeoutMs, \{\n\s*method: "POST"/, "the write is bounded");
  assert.match(storeSource, /readJsonWithDeadline\(response, timeoutMs\)/, "and so is the body: headers-then-silence is the same starved pool");
});

test("every locale names the switch and says what each state does", () => {
  for (const key of ["topbar.supervisor", "topbar.supervisorOn", "topbar.supervisorOff", "topbar.supervisorSaving", "topbar.supervisorFailed", "topbar.supervisorNewOn", "topbar.supervisorNewOff"]) {
    assert.equal(locales.split(`"${key}"`).length - 1, 3, `${key} exists in en, zh-CN and zh-TW`);
  }
});

test("a conversation with no id answers from the browser's standing choice, and the choice lands in the record at birth", () => {
  // The new-session page's dot. Supervision is a server record keyed by a session id, so before the
  // first prompt there is no id to write — and the answer to that must not be "no click". The dot
  // reads and writes `lib/new-session-supervisor.ts` (settled at once: a local answer needs no server,
  // so it is never pending/saving/failed), and the request that mints the id carries the choice so the
  // route writes the real record with the id, before any run of that conversation can end.
  assert.match(hookSource, /export function useNewSessionSupervisor\(/, "the no-id half of the switch is a hook of its own");
  assert.match(hookSource, /const \[enabled, setEnabled\] = useState\(NEW_SESSION_SUPERVISOR_DEFAULT\);/,
    "the page's first paint is the default, so a server render and the browser agree (every localStorage pref is read after mount)");
  assert.match(hookSource, /const flippedRef = useRef\(false\);\n(?:\s*\/[^\n]*\n)*\s*useLayoutEffect\(\(\) => \{\n\s*if \(!newSessionDraftKey\) return;/,
    "the standing choice is resolved before the first paint, for the fresh composer this page is answering for (the dot's ink is the Send disc's ink, so a page that reads as off never paints green first)");
  assert.match(hookSource, /const hasSavedText = hasStoredDraftContent\(key\);/, "a saved prompt is known on the mount tick (words are localStorage)");
  assert.match(hookSource, /hasStoredDraftAttachments\(key\)/, "a saved screenshot or attached file is known one step later (bytes are IndexedDB)");
  assert.match(hookSource, /setEnabled\(resolveNewSessionSupervisor\(key, hasSavedText \|\| hasSavedAttachments\)\);/,
    "a page that opens onto nothing resolves to the default (on), clearing the switch-off the draft that is gone left behind");
  assert.match(hookSource, /flippedRef\.current = true;/, "a flip the reader made stands against the byte store's late answer");
  assert.match(hookSource, /writeNewSessionSupervisor\(next\)/);
  assert.match(hookSource, /const enabled = sessionId === null\n\s*\? nextConversation\.enabled\n\s*: conversationSupervisorEnabled\(state, sessionId\);/,
    "one switch, two answers: the record for a conversation that has an id, the standing choice for one that does not");
  assert.match(hookSource, /const synced = sessionId === null \? true : serverSynced;/,
    "a local answer is settled the moment it is read, so the new-session dot paints real ink, never the 'reading' blank");
  assert.match(hookSource, /const saving = sessionId === null \? false : serverSaving;/);
  assert.match(hookSource, /if \(sessionId === null\) return Promise\.resolve\(nextConversation\.toggle\(\)\);/,
    "and its click writes nothing to a server that has no id to key a record by");

  assert.match(prefSource, /getPref\(APP_PREF_KEYS\.newSessionSupervisor\) === "false" \? false : NEW_SESSION_SUPERVISOR_DEFAULT/,
    "on is the default, and only the one stored word mutes a conversation");
  assert.match(prefSource, /removePref\(APP_PREF_KEYS\.newSessionSupervisor\)/,
    "on is the absence of a record in the browser exactly as on the server");
  assert.match(prefSource, /export function resolveNewSessionSupervisor\(draftKey: string, hasSavedDraft: boolean\): boolean \{\n\s*if \(hasSavedDraft\) return readNewSessionSupervisor\(\);\n\s*if \(resolvedDraftKeys\.has\(draftKey\)\) return readNewSessionSupervisor\(\);\n\s*rememberResolvedDraftKey\(draftKey\);\n\s*clearNewSessionSupervisorChoice\(\);\n\s*return NEW_SESSION_SUPERVISOR_DEFAULT;/,
    "a saved draft keeps the choice made for it; a page opened with nothing saved clears the stale choice and is on; a composer this page already resolved keeps the reader's own flip (the dot unmounts under a page overlay)");
  assert.match(prefsSource, /newSessionSupervisor: "pi-web:new-session-supervisor"/, "the pref key is in the app's one key list");
  assert.match(prefSource, /const RESOLVED_DRAFT_KEYS_MAX = \d+;/,
    "the resolved-composer guard is bounded: a page mints a composer id of its own every time it opens, so an unbounded set is a string leak in a shell left open for days");

  assert.match(agentSessionSource, /const supervisor = readNewSessionSupervisor\(\);/, "read at the instant the session is created, not cached in component state");
  assert.match(agentSessionSource, /\.\.\.\(supervisor \? \{\} : \{ supervisor: false \}\)/, "only the off choice travels: on is the absence of a record");
  assert.match(routeSource, /supervisor: requestedSupervisor, \.\.\.promptCommand/, "the field is taken out of the command forwarded to the session");
  assert.match(routeSource, /if \(requestedSupervisor === false\) \{[\s\S]*?action: "set-supervisor", ids: \[realSessionId\], supervisor: false/,
    "the route writes the record with the id it just minted, so the conversation is unsupervised from its first run");
});

test("the supervision yellow is a palette token, shared by the dot and the Send disc", () => {
  // The colour is an asked-for one (#CDC12D), so it is pinned at its one declaration — in the
  // palette block at the top of the sheet, above every rule — and the rules take it as a token.
  const palette = css.slice(0, css.indexOf("\n:root {\n  --supervisor-off-ink:"));
  assert.ok(palette.length > 0, "the supervisor tokens are declared above the off-ink group");
  assert.match(palette, /\n  --supervisor-on-ink: #cdc12d;\n/,
    "the lit supervisor's ink is exactly the asked-for #CDC12D, declared once, so no rule carries a literal");
  assert.match(palette, /\n  --supervisor-on-glyph-ink: #[0-9a-f]{6};\n/,
    "the glyph ink for that light fill is its own dark token — a light yellow needs a dark glyph in both modes");
  const on = block('.app-topbar-supervisor[aria-pressed="true"]::before');
  assert.match(on, /box-shadow: 0 0 4px var\(--supervisor-on-ink\);/, "the halo is the same ink, in the live-sync dot's shape");
  assert.match(block(':root[data-supervisor="on"]'), /--composer-send-ink: var\(--supervisor-on-ink\);/,
    "the disc takes the dot's yellow, so the two surfaces are one colour by construction");
});
