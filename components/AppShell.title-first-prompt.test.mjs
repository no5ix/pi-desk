import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The conversation header's title is a control: clicking the session name opens the
// "First User Prompt" panel — the same row the header's More menu carries, and the panel the
// reader used to reach only through that menu (components/TopbarMoreMenu → toggleTopPanel
// ("firstPrompt")). The title stays the title's own span (the header's title readers key on
// `.app-topbar-title-line > span`, and components/AppShell.topbar-branch.test.mjs pins that),
// and it is a control only for an opened conversation: the new session page has no transcript,
// and a page (Tasks, Scheduled, Artifacts, Resources) names no conversation.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const en = readFileSync(new URL("../lib/i18n/messages/en.ts", import.meta.url), "utf8");

test("the title's click opens the First User Prompt panel, only for an opened conversation", () => {
  assert.match(appShell, /const titleOpensFirstPrompt = showChat && !pageOpen && selectedSession !== null;/,
    "the gate: a conversation is open (not a page, not the new-session page without a session)");
  const span = appShell.match(/<span\s+className=\{titleOpensFirstPrompt \? "app-topbar-title-open" : undefined\}[\s\S]*?\{topBarTitle\}<\/span>/);
  assert.ok(span, "the title span carries the control class when the gate is open");
  assert.match(span[0], /onClick=\{titleOpensFirstPrompt \? \(\) => toggleTopPanel\("firstPrompt"\) : undefined\}/,
    "the click opens the panel through the header's own toggle (and closes it on a second click)");
  assert.match(span[0], /role=\{titleOpensFirstPrompt \? "button" : undefined\}/, "it is a button to a screen reader, plain text otherwise");
  assert.match(span[0], /tabIndex=\{titleOpensFirstPrompt \? 0 : undefined\}/, "the keyboard reaches it when it is a control");
  assert.match(span[0], /aria-label=\{titleOpensFirstPrompt \? translate\("user\.firstPrompt"\) : undefined\}/,
    "its accessible name is the panel's own words, the same label the More menu's row carries");
  assert.match(span[0], /aria-pressed=\{titleOpensFirstPrompt \? activeTopPanel === "firstPrompt" : undefined\}/,
    "the open state is reported");
  assert.match(span[0], /onKeyDown=[\s\S]*?event\.key === "Enter" \|\| event\.key === " "[\s\S]*?toggleTopPanel\("firstPrompt"\)/,
    "Enter and Space open it, like any button");
  assert.ok(en.includes('"user.firstPrompt": "User First Prompt"'), "the label exists");
});

test("the title control's plate is the project button's plate, in the fork sheet", () => {
  // The reader's report on the phone: the title's background band had no proper border
  // radius. A full-width flex band at 2px padding is a strip whose corners read as a cut
  // rectangle; the project button's plate is a 1px 4px box at the radius token, content-sized.
  // Measured in the topbar fixture (e2e/topbar-project-row): plate height 15.19px = the chip's
  // 15.19px, radius 6px = the chip's 6px, and a short name's plate is 71px around 63px of text.
  const rule = css.match(/\.app-topbar-title-open \{[\s\S]*?\}/);
  assert.ok(rule, "the class is in app/native-theme.css (fork styling lives there)");
  assert.match(rule[0], /cursor: pointer;/, "the title says it is clickable");
  assert.match(rule[0], /padding: 1px 4px;\s*margin: -1px -4px;/,
    "the project button's own padding, paid back by the matching negative margins: the text paints exactly where the plain title did");
  const chipRule = css.match(/\.app-topbar-project-hit,[\s\S]*?\}/);
  assert.ok(chipRule, "the project button's plate rule is in the sheet");
  assert.equal(rule[0].match(/border-radius: ([^;]+);/)[1], chipRule[0].match(/border-radius: ([^;]+);/)[1],
    "the plate's border radius is the project button's radius, the same token");
  assert.match(css, /\.app-topbar-title-line > \.app-topbar-title-open \{[\s\S]*?flex: 0 1 auto;/,
    "the plate is content-sized like a chip's: the full-width flex band was the flat strip whose corners read as a cut rectangle; a long name still ellipsizes on min-width: 0");
  const hover = css.match(/\.app-topbar-title-open:hover \{[\s\S]*?\}/);
  assert.ok(hover && /background: var\(--bg-hover\);/.test(hover[0]), "the hover ink is the app's shared plate, no new color");
  const focus = css.match(/\.app-topbar-title-open:focus-visible \{[\s\S]*?\}/);
  assert.ok(focus && /outline: 2px solid var\(--accent\);/.test(focus[0]), "the keyboard focus ring is the app's");
});
