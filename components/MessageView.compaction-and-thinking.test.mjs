import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const { getLocalePlugin, getSupportedLocales } = await createJiti(import.meta.url).import("../lib/i18n/registry.ts");

// Two cards that used to open by shouting their whole text:
//  · the compaction / branch-summary card opens collapsed, and its header is the toggle;
//  · a thinking card inside a turn's Process details opens collapsed even when the
//    "expand thinking by default" preference is on.

const messageView = readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const chatWindow = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the compaction card is collapsed when a session opens, and its header toggles it", () => {
  const card = messageView.match(/function CompactionMessageView\([\s\S]*?\n\}/)[0];
  assert.match(card, /const \[expanded, setExpanded\] = useState\(false\);/, "collapsed by default");
  assert.match(card, /<button\s+type="button"\s+className="compaction-card-header"\s+aria-expanded=\{expanded\}/,
    "the header row is a real button, so it is reachable by keyboard and screen reader");
  assert.match(card, /onClick=\{\(event\) => \{\s*onContentToggle\?\.\(event\.currentTarget\);\s*setExpanded\(\(value\) => !value\);\s*\}\}/,
    "one click toggles it, and the scroll viewport is told first so the page keeps its place");
  assert.match(card, /title=\{t\(expanded \? "chat\.collapseCompaction" : "chat\.expandCompaction"\)\}/);
  assert.match(card, /className="compaction-card-chevron"\s+data-expanded=\{expanded \? "true" : "false"\}/);
  assert.match(card, /\{expanded && \(\s*<div\s+className="compaction-card-body"\s+style=\{\{\s*padding: "11px 13px 12px",[\s\S]*?\}\}\s*>/,
    "the body, the summary and the file lists are what collapses");
  assert.match(card, /fontFamily: "var\(--font-ui\)",\s*fontSize: "var\(--fs-caption\)",\s*letterSpacing: "normal",\s*lineHeight: 1\.7,/,
    "the body carries the reply's type at the thinking card's size, so the intro line and the summary are one prose");
  assert.match(card, /\{kind === "branch_summary" \? "branch summary" : "compaction"\}/,
    "the label and the time stay visible while it is closed");
  assert.match(css, /\.compaction-card-header:hover \{\s*background: var\(--bg-hover\);/);
  assert.match(css, /\.compaction-card-header:focus-visible \{/);
  // One plate, header and body: the flat layer fills both with the same token.
  assert.match(css, /\.compaction-card-header,\s*\.compaction-card-body \{\s*background: var\(--bg-subtle\) !important;/,
    "the opened summary wears the header's background, so the card is one tinted note");
  assert.match(css, /\.compaction-card-chevron\[data-expanded="true"\] \{\s*transform: rotate\(90deg\);/);
});

test("a thinking card inside Process details starts collapsed; the preference rules outside it", () => {
  assert.ok(existsSync(new URL("./process-details-context.ts", import.meta.url)), "one new fork file, not a prop chain through upstream signatures");
  const context = readFileSync(new URL("./process-details-context.ts", import.meta.url), "utf8");
  assert.match(context, /export const ProcessDetailsContext = createContext\(false\);/);
  assert.match(messageView, /import \{ ProcessDetailsContext \} from "\.\/process-details-context";/);
  const thinking = messageView.match(/export function ThinkingBlock\([\s\S]*?\n\}\n/)[0];
  assert.match(thinking, /const insideProcessDetails = useContext\(ProcessDetailsContext\);/);
  // One rule decides both the initial state and a preference change, and it is a
  // position: the newest thinking opens whatever the switch says, and the switch reaches
  // only the newest reply — see components/MessageView.latest-thinking.test.mjs.
  assert.match(thinking, /const expandedByRule = \(\) =>\s*expandByDefault \|\| \(latestReply && isThinkingExpandedByDefault\(\) && !insideProcessDetails\);/);
  assert.match(thinking, /const \[expanded, setExpanded\] = useState\(expandedByRule\);/);
  assert.match(thinking, /const onChange = \(\) => \{\s*if \(!touchedRef\.current\) setExpanded\(expandedByRule\(\)\);\s*\};/,
    "flipping the preference keeps a group's cards collapsed, and leaves a card the user opened alone");
  assert.match(thinking, /return \(\) => window\.removeEventListener\(THINKING_EXPANDED_EVENT, onChange\);\n(.*\n)?  \}, \[insideProcessDetails, expandByDefault, latestReply\]\);/,
    "the listener's deps carry every input of the rule (`expandedByRule` is rebuilt every render, so the call itself is not a dep)");
  const group = chatWindow.match(/function ProcessDetailsGroup\([\s\S]*?\n\}/)[0];
  assert.match(group, /<ProcessDetailsContext\.Provider value=\{true\}>\s*\{children\}\s*<\/ProcessDetailsContext\.Provider>/,
    "the flag travels with the group, so a thinking message on its own keeps the preference");
});

test("every locale can open and close the compaction summary", () => {
  for (const locale of getSupportedLocales()) {
    const messages = getLocalePlugin(locale).messages;
    assert.ok(messages["chat.expandCompaction"], `${locale} has chat.expandCompaction`);
    assert.ok(messages["chat.collapseCompaction"], `${locale} has chat.collapseCompaction`);
  }
});

test("a reply that arrived as reasoning is shown as the report, not as a thinking card", () => {
  // The props type is a multi-line literal, so a lazy `\n}` match stops at its closing brace.
  // Take the function from its name to the next top-level one.
  const reasoningStart = messageView.indexOf("function ReasoningAnswerBlock(");
  assert.ok(reasoningStart >= 0, "the reasoning-only reply has its own renderer");
  const reasoning = messageView.slice(reasoningStart, messageView.indexOf("\nfunction ", reasoningStart + 10));
  assert.match(reasoning, /SafeMarkdownBody[^>]*artifacts>\{text\}/,
    "the reasoning is rendered as the reply's markdown prose, artifacts and file links included");
  assert.match(reasoning, /const text = content \?\? block\.thinking;/, "the deferred full text wins, the preview is the fallback");
  assert.match(reasoning, /t\("chat\.replyArrivedAsReasoning"\)/,
    "one muted line says the answer arrived as reasoning, so the report is not passed off as a normal reply");

  assert.match(messageView, /answerFromReasoning=\{reasoningAnswer && orderIndex === lastThinkingOrderIndex\}/,
    "only the newest reasoning of the reply is the answer; the reasoning before it stays a card");
  const blockView = messageView.match(/function BlockView\([\s\S]*?\n\}/)[0];
  assert.match(blockView, /if \(block\.type === "thinking"\) \{[\s\S]*if \(answerFromReasoning\) \{[\s\S]*<ReasoningAnswerBlock/,
    "the thinking branch answers with prose before it reaches the card");

  assert.match(css, /\.message-reasoning-answer-notice \{[^}]*color: var\(--text-muted\)/,
    "the notice is the app's muted ink at the caption size, not a bespoke color");
  assert.ok(!/\.message-reasoning-answer \{/.test(css),
    "the prose is styled as a normal reply: the wrapper carries no rule of its own");

  for (const locale of getSupportedLocales()) {
    const messages = getLocalePlugin(locale).messages;
    assert.ok(String(messages["chat.replyArrivedAsReasoning"] ?? "").length > 10,
      `${locale} says it too, in its own words`);
  }
});
