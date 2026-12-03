import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sidebarSource = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const messageSource = readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8");

test("session rows keep the action menu reachable on touch devices", () => {
  assert.match(sidebarSource, /matchMedia\?\.\("\(hover: none\)"\)/);
  assert.match(sidebarSource, /hovered \|\| treeFocused \|\| touchMode \|\| menuOpen \?/);
});

test("message actions stay reachable for keyboard and touch users", () => {
  assert.match(messageSource, /className="message-copy-actions"/);
  assert.match(messageSource, /className="user-msg-actions"/);
  assert.match(messageSource, /aria-live="polite"/);
  assert.doesNotMatch(messageSource, /pointerEvents: hovered/);
  assert.doesNotMatch(messageSource, /opacity: hovered/);
});

test("a running session keeps \"Edit from here\" available on every prompt", () => {
  const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindowSource, /onEditContent=\{handleEditContent\}/);
  assert.match(chatWindowSource, /editDuringRun=\{sessionBusy\}/,
    "the tip is worded for a live run, on every row; the button is the same button");
  assert.doesNotMatch(chatWindowSource, /editDisabled=/, "no row is offered a disabled edit");
  assert.doesNotMatch(chatWindowSource, /canEditWaitingPrompt|canEditThisRunningPrompt/,
    "no run phase and no row position gates the affordance any more");
  assert.doesNotMatch(messageSource, /editBlocked|editFromHereBusyTitle/,
    "the edit is never disabled by a running session, so its busy refusal is gone");
  assert.match(messageSource, /onClick=\{\(\) => onEditContent!\(editTarget, entryId!\)\}\n\s*title=\{editTitle\}/,
    "the button is enabled and carries its tip");
  assert.match(messageSource, /t\("i18n\.editFromHereRunningTitle"\)/,
    "during a run the tip names when the rewrite can land");
});

test("rename and delete failures surface an error instead of being swallowed", () => {
  assert.match(sidebarSource, /sidebar\.renameFailed/);
  assert.match(sidebarSource, /sidebar\.deleteFailed/);
  assert.match(sidebarSource, /role="alert"/);
  assert.doesNotMatch(sidebarSource, /\/\* ignore \*\//);
});

test("interrupted tool calls render a cancelled marker instead of success styling", () => {
  // Loaded (non-streaming) message + no paired result ⇒ aborted.
  assert.match(messageSource, /aborted=\{!isStreaming && !result\}/);
  assert.match(messageSource, /t\("chat\.toolCancelled"\)/);
  // Aborted styling is neutral slate, distinct from success: the card names its state
  // and the app's stylesheet paints that state (deeper than the 6% wash that read as
  // a blank row on a phone).
  assert.match(messageSource, /className=\{`tool-call-card\$\{isError \? " is-error" : aborted \? " is-aborted" : ""\}`\}/);
  const themeCss = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(themeCss, /\.tool-call-card\.is-aborted\s*\{[^}]*rgba\(148, 163, 184, 0\.11\)/);
  assert.match(themeCss, /\.tool-call-card\s*\{[^}]*rgba\(34, 197, 94, 0\.085\)/);
});
