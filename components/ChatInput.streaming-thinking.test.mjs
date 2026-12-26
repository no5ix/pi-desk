import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const session = (await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const rows = (await readFile(new URL("./ComposerReasoningRows.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
test("keeps one thinking control and lets it change the level while the session is busy", () => {
  // The reasoning rows are the hub's page now (ComposerReasoningRows): the
  // host wires them whenever a level handler exists, with no streaming gate,
  // and the SDK re-reads the level before every model request (#851).
  assert.match(source, /reasoning=\{onThinkingLevelChange \? \{/);
  assert.doesNotMatch(source, /reasoning=\{isStreaming/);
  assert.doesNotMatch(rows, /disabled/);
  assert.match(rows, /onSelect=\{\(\) => onPick\(lvl\)\}/);
});

test("shows the resolved level and treats auto as an uncommitted default", () => {
  assert.match(source, /resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto"/);
  assert.match(source, /isAutoThinkingSelection/);
  assert.match(rows, /const isActive = lvl === "auto" \? isAuto : !isAuto && resolvedLevel === lvl;/);
  assert.match(source, /if \(!active \|\| isAutoThinkingSelection\) onThinkingLevelChange\(level\);/);
});

test("session hook layers thinking like the model selector", () => {
  assert.match(session, /displayThinkingLevel = isNew/);
  assert.match(session, /newSessionThinkingLevel \?\? newSessionDefaultThinkingLevel/);
  assert.match(session, /isAutoThinkingSelection: isNew && newSessionThinkingLevel === null/);
  assert.match(session, /if \(state\?\.thinkingLevel !== undefined\) \{\s*setLiveThinkingLevel\(asConcreteThinkingLevel\(state\.thinkingLevel\)\);/);
  const start = session.slice(session.indexOf('case "agent_start":'), session.indexOf('case "agent_end":'));
  assert.doesNotMatch(start, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}`\)/);
  assert.match(session, /if \(level === "auto"\) \{/);
});
