/**
 * Process hygiene: a task that started a dev server stops it, and stops the Pi SDK runtime it
 * started, before it reports.
 *
 * The runtime is spawned `detached`, so it is in no dev server's process group: Ctrl-C, a
 * `next dev` exit, an HMR restart, and a killed background task all leave it running. That is why
 * the habit this pins keeps recurring — an agent kills the server, sees the app stop answering, and
 * calls the task finished while a runtime keeps holding sessions, MCP children, and the checkout's
 * endpoint. A doc that says "clean up when you are done" reads as optional; these docs state the
 * sequence, and this test fails on the permissive wording that let the leak back in.
 *
 * The other half of the rule is ownership: an *adopted* runtime is the user's daemon and an agent
 * must never stop it. A hygiene doc that only says "stop the runtime" is an instruction to kill the
 * user's running agents.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const AGENTS = "AGENTS.md";
const WORKFLOW = "docs/agents/workflow.md";
const RUNTIME_DOC = "docs/agents/runtime.md";

/** The docs that tell an agent what to do, as opposed to topic notes that mention a command in passing. */
const INSTRUCTION_DOCS = [AGENTS, WORKFLOW, RUNTIME_DOC];

/** GitHub's heading anchor: lower-case, punctuation dropped, spaces to hyphens. */
function anchorOf(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replace(/\s+/g, "-");
}

function anchors(doc) {
  return new Set([...doc.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchorOf(m[1])));
}

test("AGENTS.md makes teardown a numbered rule of the task", () => {
  const agents = read(AGENTS);
  assert.match(agents, /^### 7\. Leave no dev server, runtime, or background process behind$/m,
    "the rule is a numbered step of the workflow, not advice in a note");
  assert.match(agents, /\*\*A task that started a process is not finished until that process is stopped\.\*\*/m,
    "the rule is stated as a completion condition");
  assert.match(agents, /it is in no server's process\ngroup, so Ctrl-C, a `next dev` exit, an HMR restart, a closed shell, and stopping the server/,
    "the doc says why stopping the server is not enough: the runtime is detached");
  assert.match(agents, /`Pi SDK runtime: started \(pid …\)`\n  is this task's runtime/, "the launcher's line decides what the task owns: started means stop it");
  assert.match(agents, /adopted the runtime already running for this checkout\n\s+\(pid …\)` is the user's daemon and is \*\*not\*\* the task's to stop/,
    "an adopted runtime is the user's daemon, never the task's to stop");
  assert.match(agents, /Stop the runtime this task started with `npm run runtime:stop`/, "the stop command is named");
  assert.match(agents, /Never stop an adopted runtime, never `pkill`\/`killall` a runtime, never delete an endpoint record/,
    "kill-by-name and record/socket deletion are named as non-cleanup");
  assert.match(agents, /`npm run runtime:status` prints `Pi SDK runtime: not running \(…\)`/, "teardown is verified, not assumed");
  assert.match(agents, /Teardown happens before the final report, and it happens for a blocked task too/,
    "a blocked task that leaves a server and a runtime running is a leak, not a paused task");

  // The report rule stays the step after teardown, so the sequence ends by reporting a clean machine.
  assert.match(agents, /^### 8\. Report exact commit metadata$/m, "the commit report follows teardown in the sequence");

  // Sentences that read as permission, the shape a leak returns in.
  for (const permitted of [
    "the runtime can be left running",
    "leave the runtime for the user",
    "stop the runtime when convenient",
    "stopping the server stops the runtime",
  ]) {
    assert.ok(!agents.includes(permitted), `AGENTS.md keeps the permissive sentence: ${permitted}`);
  }
});

test("the workflow makes teardown a step of the verification sequence", () => {
  const workflow = read(WORKFLOW);
  assert.match(workflow, /^## Started processes are part of the task$/m, "the workflow owns a section for it");
  assert.match(workflow, /8\. Stop every process this task started: the web server, then the Pi SDK runtime it started — never\n   one it adopted/,
    "teardown is step 8 of the sequence, between the diff review and the record");
  assert.match(workflow, /9\. Record commands, exact outcomes, and any unverified criteria\./,
    "the record of outcomes comes after the machine is clean");
  assert.match(workflow, /the runtime is NOT in this process group/, "the section shows why the runtime outlives the server");
  assert.match(workflow, /`Pi SDK runtime: started \(pid …\)` — this task created it, so this task stops it/,
    "started means the task stops it");
  assert.match(workflow, /adopted the runtime already running for this checkout[\s\S]{0,200}Do not stop it/,
    "adopted means it is not the task's to stop");
  assert.match(workflow, /Stop the runtime the task started: `npm run runtime:stop`/, "the stop command is named");
  assert.match(workflow, /What is never cleanup: `pkill`\/`killall` by name/, "the destructive shortcuts are named and refused");
  assert.match(workflow, /Teardown is not reserved for a finished task/, "blocked work cleans up too");
  assert.match(workflow, /Before the final report, stop every process this task started/,
    "the commit/push section restates teardown before the report");

  for (const permitted of [
    "the agent may leave the runtime running",
    "no need to stop the runtime",
    "stopping the dev server is enough",
  ]) {
    assert.ok(!workflow.includes(permitted), `the workflow keeps the permissive sentence: ${permitted}`);
  }
});

test("the runtime doc states an agent's teardown beside the detachment that causes the leak", () => {
  const doc = read(RUNTIME_DOC);
  assert.match(doc, /^### Who stops it: an agent's teardown$/m, "the runtime's own doc carries the rule");
  assert.match(doc, /`Pi SDK runtime: started \(pid …\)` — the launcher created it for this command/,
    "the launcher's line is the ownership statement");
  assert.match(doc, /adopted the runtime already running for this checkout \(pid …\)` — it is somebody's/,
    "an adopted runtime is somebody else's daemon");
  assert.match(doc, /an agent that stops one ends the agent sessions of everyone using the app/,
    "the cost of stopping a user's runtime is stated");
  assert.match(doc, /Stopping the runtime is `npm run runtime:stop` \/ `node bin\/runtime\.mjs stop`/,
    "the runtime stop commands are named, with the tool beneath them");
  assert.match(doc, /`npm run dev:stop` \(`node bin\/runtime\.mjs dev-stop`\) stops the Next\.js server first and the runtime\nsecond/,
    "dev:stop is the two-process stop, not a runtime:stop alias");
  assert.match(doc, /Nothing else is a stop\./, "kill-by-name, record removal, and socket unlink are refused");
  assert.match(doc, /prints `Pi SDK runtime: not running \(…\)`, and that is the verification an agent puts in its report/,
    "runtime:status is the verification the report carries");
  assert.match(doc, /teardown is a step of the verification\nsequence, before the final report/, "the runtime doc points at the workflow's sequence");
});

test("every doc that tells the reader to start a server names the runtime stop command", () => {
  // An instruction-shaped doc is how an agent learns a command set. A doc that shows `npm run dev`
  // and never shows `npm run runtime:stop` teaches the start without the teardown.
  for (const rel of INSTRUCTION_DOCS) {
    const text = read(rel);
    if (!/npm run (dev|web|start|dev:lan)\b/.test(text)) continue;
    assert.match(text, /npm run runtime:stop|npm run dev:stop|bin\/runtime\.mjs stop/,
      `${rel} shows a launcher without showing how to stop the runtime it starts`);
  }
});

test("the hygiene docs name commands that exist, and links that resolve", () => {
  const scripts = new Set(Object.keys(JSON.parse(read("package.json")).scripts ?? {}));
  for (const rel of INSTRUCTION_DOCS) {
    for (const match of read(rel).matchAll(/npm run ([a-z][\w:-]*)/g)) {
      assert.ok(scripts.has(match[1]), `${rel} tells the agent to run \`npm run ${match[1]}\`, which package.json does not define`);
    }
  }

  const anchorsByDoc = new Map(INSTRUCTION_DOCS.map((rel) => [rel, anchors(read(rel))]));
  for (const rel of INSTRUCTION_DOCS) {
    for (const link of read(rel).matchAll(/\]\((docs\/[\w\-/]+\.md|AGENTS\.md)(#([\w-]+))?\)/g)) {
      const target = link[1] === rel ? rel : link[1];
      if (!INSTRUCTION_DOCS.includes(target)) continue;
      if (!link[3]) continue;
      assert.ok(anchorsByDoc.get(target).has(link[3]),
        `${rel} links to ${target}#${link[3]}, which is not a heading anchor there`);
    }
  }
});
