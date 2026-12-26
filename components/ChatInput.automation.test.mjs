import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
// The gear menu itself is fork-owned and lives outside ChatInput.
const menuSource = readFileSync(new URL("./SessionAutomationMenu.tsx", import.meta.url), "utf8");

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function render(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        onSetAutomation() {},
        ...props,
      }),
    ),
  );
}

test("automation gear exposes the four session-automation controls", () => {
  // The gear is a page of the `+` hub: the row shows only when the panel opens,
  // so the wiring is pinned in the source, and the hub row names the page.
  assert.match(source, /session=\{automationKnown \|\| canCompactNow \? \{[\s\S]*?automation: automationKnown \? automation : undefined,/);
  const hub = readFileSync(new URL("./ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(hub, /label=\{t\("chat\.sessionAutomation"\)\}/);
  // Popover content renders in static markup (server render has no toggle state,
  // so assert the controls' labels exist inside the source popover markup).
  assert.match(menuSource, /t\("chat\.autoCompaction"\)/);
  assert.match(menuSource, /t\("chat\.autoRetry"\)/);
  assert.match(menuSource, /onSetAutomation\(\{ autoCompaction: e\.target\.checked \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ autoRetry: e\.target\.checked \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ steeringMode: mode \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ followUpMode: mode \}\)/);
});

test("automation gear stays hidden while values are unknown (new session)", () => {
  assert.match(source, /const automationKnown = Boolean\(onSetAutomation && automation && \(automation\.autoCompactionEnabled !== null/);
  assert.match(source, /session=\{automationKnown \|\| canCompactNow \?/);
});

test("server supports the automation command set end to end", () => {
  const rpc = readFileSync(new URL("../lib/rpc-manager.ts", import.meta.url), "utf8");
  for (const cmd of ["set_auto_compaction", "set_auto_retry", "set_steering_mode", "set_follow_up_mode", "abort_retry"]) {
    assert.match(rpc, new RegExp(`case "${cmd}"`), cmd);
  }
  assert.match(rpc, /steeringMode: this\.inner\.steeringMode/);
  assert.match(rpc, /followUpMode: this\.inner\.followUpMode/);
  const hook = readFileSync(new URL("../hooks/useSessionAutomation.ts", import.meta.url), "utf8");
  assert.match(hook, /type: "set_auto_compaction", enabled: change\.autoCompaction/);
  assert.match(hook, /type: "set_steering_mode", mode: change\.steeringMode/);
});

test("narrow screens keep Stop one tap away while streaming", () => {
  const html = render({ isStreaming: true });
  assert.equal((html.match(/data-action="stop"/g) ?? []).length, 1);
  const stopAt = html.indexOf('data-action="stop"');
  const actionsAt = html.indexOf('class="chat-composer-actions"');
  const controlsAt = html.indexOf('class="chat-composer-controls"');
  assert.ok(actionsAt >= 0, "the card holds one control row");
  assert.ok(stopAt > actionsAt, "Stop is in the card's control row, in reach of the text");
  assert.ok(stopAt > controlsAt, "Stop sits outside the controls a phone folds behind More");
  assert.match(html, /aria-label="Stop agent"/);
  assert.doesNotMatch(html, /composer-stop-button/);
});

test("tool preset control dims instead of vanishing while streaming", () => {
  // The preset is a hub row now: it renders whenever a preset handler exists,
  // with no streaming gate on the row itself.
  assert.match(source, /tools=\{onToolPresetChange \? \{/);
  const hub = readFileSync(new URL("./ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(hub, /\{tools && \(\s*<PlusRow/);
});
