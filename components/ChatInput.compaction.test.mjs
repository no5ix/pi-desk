import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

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
        onCompact() {},
        onAbortCompaction() {},
        isStreaming: false,
        ...props,
      }),
    ),
  );
}

test("auto-compaction mid-run stays visible with a stop control", () => {
  const html = render({ isStreaming: true, isCompacting: true });
  // The `+` is the stop control while a compaction runs: it carries the
  // data-compacting mark and the title names the run.
  assert.match(html, /data-compacting="true"/);
  assert.match(html, /title="Stop compaction"/);
  assert.doesNotMatch(html, />Compacting…</);
});

test("manual compact is offered from the session menu when idle and hidden while merely streaming", () => {
  // The hub's session page holds the manual compact; it is wired only when
  // idle (canCompactNow), so a streaming run offers no compact row.
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /const canCompactNow = Boolean\(onCompact && !isStreaming && !isCompacting\);/);
  assert.match(source, /onCompact=\{canCompactNow \? onCompact : undefined\}/);
});
