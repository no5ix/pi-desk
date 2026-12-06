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

test("a tool call is cancelled only when the run is not inside it", () => {
  // Loaded (non-streaming) message + no paired result used to be the whole rule. It is half
  // true: a command the runtime is still running has no result by definition, so a build
  // eight hours into its run painted "cancelled" over a live process — and a reload of that
  // session had no events to correct it, because the row's events are never replayed. The
  // card now asks which calls are live: the ones this view's events opened, plus the ones the
  // server says the run holds.
  assert.match(messageSource, /aborted=\{!isStreaming && !result && !held\}/);
  assert.match(messageSource, /runningToolCallIds\?\.has\(tc\.toolCallId\)/);
  // Membership decides the card, so the comparator compares it — by content, because the set
  // is rebuilt whenever the run's phase object changes and no row re-renders for that.
  assert.match(messageSource, /haveSameRunningToolCalls\(prev\.runningToolCallIds, next\.runningToolCallIds\)/);

  const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindowSource, /runningToolCallIds=\{runningToolCallIds\}/, "the row is handed the set");
  const hookSource = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  assert.match(hookSource, /const runningToolCallIds = useMemo<ReadonlySet<string>>/, "the set is the union of both halves");
  assert.match(hookSource, /state\?\.runLiveness\?\.runningToolCallIds/, "the server's list is the half a reload has");
  const rpcSource = readFileSync(new URL("../lib/rpc-manager.ts", import.meta.url), "utf8");
  assert.match(rpcSource, /runningToolCallIds: watch\.toolCallIds/, "the run's own tool events answer it");

  assert.match(messageSource, /t\("chat\.toolCancelled"\)/);
  // Aborted styling is neutral slate, distinct from success: the card names its state
  // and the app's stylesheet paints that state (deeper than the 6% wash that read as
  // a blank row on a phone). A held call gets neither: it is neither cancelled nor done.
  assert.match(messageSource, /className=\{`tool-call-card\$\{isError \? " is-error" : aborted \? " is-aborted" : ""\}`\}/);
  const themeCss = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(themeCss, /\.tool-call-card\.is-aborted\s*\{[^}]*rgba\(148, 163, 184, 0\.11\)/);
  assert.match(themeCss, /\.tool-call-card\s*\{[^}]*rgba\(34, 197, 94, 0\.085\)/);
});
