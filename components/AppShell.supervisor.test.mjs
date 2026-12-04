import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The conversation header's **supervisor switch**: the dot in front of the session title.
//
// What this file pins is the shape the user asked for and the rules the answer depends on:
//   - the dot is **before** the session title and on the **title's own row** (`.app-topbar-title-line`),
//     never centred in the header band; it is for a conversation and nothing else;
//   - it is a real button, and its **default is on** (on is the absence of a record);
//   - its ink is the file header's live-sync dot's ink (`--success`), not a colour of its own;
//   - its box is the **session title's own height** (`--fs-small`, the token the title's
//     `font-size` uses), while the **hit box** stays a target a thumb can hit;
//   - the state is the server's and per conversation, and it reaches the announcer
//     (`lib/task-completion-server.ts`) that it controls.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const switchSource = readFileSync(new URL("./TopbarSupervisorSwitch.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hookSource = readFileSync(new URL("../hooks/useConversationSupervisor.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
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
  const titleTextAt = appShell.indexOf("<span title={topBarTitle}>", lineAt);
  assert.ok(lineAt > titleAt, "the title block opens with the title's own row");
  assert.ok(at > lineAt && at < titleTextAt, "the dot leads the name **on the name's own line**, never after it");
  assert.ok(!/<TopbarSupervisorSwitch[\s\S]*?<div className="app-topbar-title">/.test(appShell),
    "the switch is never a child of the bar's row: placed outside the title block, the bar's `align-items: center` centres it in the band, and the dot stops belonging to the session name");
  const gate = appShell.slice(appShell.lastIndexOf("\n", appShell.lastIndexOf("{", at)) , at);
  assert.match(gate, /showChat && !pageOpen && selectedSession !== null/,
    "it appears for an open conversation: a page (Settings, Artifacts, Scheduled) has no conversation to supervise");
  assert.match(appShell.slice(at, at + 120), /sessionId=\{selectedSession\.id\}/, "the switch belongs to the conversation whose name it leads");
});

test("the switch is a dot button whose default is on", () => {
  assert.match(switchSource, /<button\n\s*type="button"\n\s*className="app-topbar-supervisor"/, "a real <button>, styled by a class");
  assert.match(switchSource, /aria-pressed=\{on\}/, "a toggle announces its state; the accessible name does not repeat it");
  assert.match(switchSource, /aria-label=\{t\("topbar\.supervisor"\)\}/, "an icon-only control names itself");
  assert.match(switchSource, /title=\{t\(on \? "topbar\.supervisorOn" : "topbar\.supervisorOff"\)\}/);
  assert.ok(!/style=\{\{/.test(switchSource), "no inline style: the sheet owns the dot");
  // On is the absence of a record, and the dot says so before the server has answered.
  assert.match(switchSource, /const on = enabled && synced;/);
  assert.match(hookSource, /conversationSupervisorEnabled\(state, sessionId\)/);
  assert.match(sharedSource, /return entry\?\.supervisor !== false;/, "a session nobody switched off is supervised");
  assert.match(switchSource, /data-pending=\{synced \? undefined : "true"\}/,
    "before the state is read the dot is neutral, so a silenced conversation never flashes green on reload");
});

test("the dot's ink is the live-sync dot's ink", () => {
  // The file header's live-sync dot is the app's one "this is live and watched" mark.
  const live = block(".file-viewer-live-status.is-live .file-viewer-live-indicator");
  assert.match(live, /background: var\(--success\);/);
  const on = css.match(/\.app-topbar-supervisor\[aria-pressed="true"\]::before \{[\s\S]*?\n\}/);
  assert.ok(on, "the on state is a named rule");
  assert.match(on[0], /background: var\(--success\);/, "the same token, so the two dots are one colour by construction");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(on[0]), "no literal colour in the dot's rule");
  const base = block(".app-topbar-supervisor::before");
  assert.match(base, /background: var\(--text-dim\);/, "off is the live indicator's neutral ink, so the switch reads as a state");
});

test("the dot is the session title's height, and the button stays a target", () => {
  const title = block(".app-topbar-title > span");
  assert.match(title, /font-size: var\(--fs-small\);/, "the title's height is --fs-small");
  const line = block(".app-topbar-title-line");
  assert.match(line, /display: flex;\n  align-items: center;/,
    "the dot shares the session name's row, so it is centred on the name's text and not on the band's centre");

  const box = block(".app-topbar-supervisor");
  assert.match(box, /font-size: var\(--fs-small\);/, "the button takes the title's own font-size, so the dot is one em of the title");
  assert.match(box, /margin: -2\.5px 0;/,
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

test("the state is the server's, per conversation, and one stream carries its news", () => {
  assert.match(hookSource, /useSessionUiState\(\)/, "the sidebar's own state store: pins and the supervisor dot are one implementation");
  assert.match(hookSource, /action: "set-supervisor"/);
  assert.match(hookSource, /subscribeAppEvent\("running"/, "a new panel's news is a topic on the browser's one shared stream");
  assert.ok(!/new EventSource|openSharedEventStream/.test(hookSource), "never a stream of this dot's own");
  assert.match(sharedSource, /\| \{ action: "set-supervisor"; ids: string\[\]; supervisor: boolean \}/);
  // The switch reaches the thing it controls: the server's own announcer.
  assert.match(announcer, /if \(!env\.supervisorEnabled\(sessionId\)\) \{\n\s*return \{ skipped: "supervisor-off"/);
  assert.equal(announcer.split('skipped: "supervisor-off"').length - 1, 2, "a finished run and an attention push are both gated");
});

test("every locale names the switch and says what each state does", () => {
  for (const key of ["topbar.supervisor", "topbar.supervisorOn", "topbar.supervisorOff"]) {
    assert.equal(locales.split(`"${key}"`).length - 1, 3, `${key} exists in en, zh-CN and zh-TW`);
  }
});
