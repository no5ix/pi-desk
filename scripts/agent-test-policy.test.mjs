/**
 * The repository's test policy: an agent never runs the full test suite.
 *
 * `AGENTS.md` §3 and `docs/merge-verification.md` say it, every topic note that
 * names `npm test` names CI as its owner, and the app's AI Merge prompt refuses
 * it in all three languages. Every one of those sentences has existed in the
 * permissive form before, which is how a full-suite run crept back into a
 * routine task: a doc that says "not automatic" is read as "allowed", and a
 * prompt that pays for the suite at L2/L3 is what an agent obeys. This test is
 * the seam: it fails on the permissive wording, not on a green suite.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** Docs that record what a past run did; they are not instructions. */
const HISTORICAL = new Set(["docs/scheduled-tasks-spec.md", "docs/merge-history.md"]);

function markdownFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === ".next" || entry === ".next-desktop") continue;
    const abs = join(dir, entry);
    const rel = relative(ROOT, abs).split(sep).join("/");
    if (statSync(abs).isDirectory()) markdownFiles(abs, out);
    else if (entry.endsWith(".md") && !HISTORICAL.has(rel)) out.push(rel);
  }
  return out;
}

test("AGENTS.md forbids the full suite in every situation", () => {
  const agents = read("AGENTS.md");
  assert.match(agents, /### 3\. Never run the full test suite — focused tests only/, "the section is the prohibition, not a cost-benefit note");
  assert.match(agents, /Never run the full test suite, in any situation, for any task, at any risk level/, "the rule is stated in absolute words");
  assert.match(agents, /CI is the whole-tree gate and runs the full suite on every push/, "CI is named as the whole-tree run");
  assert.match(agents, /no level ever asks for a full suite/, "the levels are focused coverage, never a sweep");

  // The permissive sentences this rule replaced. Each of them read as permission:
  // "not automatic", "at most once by default", "only when ... requires it".
  for (const permitted of [
    "L0/L1 changes do not require the full unit suite",
    "L3 changes normally require one full unit-suite run",
    "Run a fresh full baseline suite only when",
    "run the full unit suite at most once by default",
    "Do not run a full target-baseline suite or a full merged-tree suite for routine changes",
  ]) {
    assert.ok(!agents.includes(permitted), `AGENTS.md keeps the permissive sentence: ${permitted}`);
  }
});

test("docs/merge-verification.md never asks for a full suite at any level", () => {
  const policy = read("docs/merge-verification.md");
  assert.match(policy, /## The full test suite is never run by an agent/, "the policy opens with the prohibition as its own rule");
  assert.match(policy, /not for a task, not for a merge, not at Level 3/, "Level 3 is named inside the prohibition");
  assert.match(policy, /A full unit suite is \*\*never\*\* run at this level/, "L2 refuses it in words");
  assert.match(policy, /CI is the comprehensive run/, "L3's whole-tree answer is CI's");
  assert.match(policy, /Keep `npm test` as the full repository unit suite, which is CI's command and CI's job\. Agents never run it/, "`npm test` is described as CI's command");

  for (const permitted of [
    "Run the full unit suite once against the final tree",
    "is **not automatic** at this level",
    "For a full local suite, use a bounded budget",
    "A fresh full baseline is justified",
    "the full unit suite once against the final merged tree",
  ]) {
    assert.ok(!policy.includes(permitted), `the policy keeps the permissive sentence: ${permitted}`);
  }
});

test("docs/agents/workflow.md keeps the verification sequence focused", () => {
  const workflow = read("docs/agents/workflow.md");
  assert.match(workflow, /Never run the full test suite at any level/, "step 5 of the sequence states the rule");
  assert.match(workflow, /never run the full test suite locally to cover it/, "a Pi upgrade does not unlock a local whole-tree run");
  for (const permitted of ["then run the full test suite", "the broadest relevant test/type/lint/build/E2E checks available"]) {
    assert.ok(!workflow.includes(permitted), `the workflow keeps the permissive sentence: ${permitted}`);
  }
});

test("the contributor guides tell the reader not to run the full suite", () => {
  assert.match(read("CONTRIBUTING.md"), /Never run the full suite \(`npm test`\)/);
  assert.match(read("docs/CONTRIBUTING.zh-CN.md"), /任何情况下都不要跑完整测试集/);
});

test("the app's AI Merge prompt refuses the full suite at every level, in every locale", () => {
  // The prompt is an agent's instruction. A level that pays for the suite here
  // is a full-suite run in every conflicted merge the app opens.
  const aiMerge = read("lib/ai-merge.ts");
  assert.match(aiMerge, /No level asks for the full unit suite/, "the seam's own comment says it");
  assert.ok(!aiMerge.includes("the full unit suite once on the merged tree"), "the comment does not ask for one at L2");

  const packs = read("lib/i18n/locale-plugins.ts");
  const verify = packs.match(/"git\.aiMergeVerifyL[123]": ".*",\n/g) ?? [];
  assert.equal(verify.length, 9, `three verification blocks per locale pack, got ${verify.length}`);
  const refuses = /Never run the full unit suite|切勿运行完整单元测试集|切勿執行完整單元測試集/;
  const asks = /full unit suite once|full unit suite on the merged tree|一次完整单元测试集|一次完整單元測試集|完整单元测试集只跑一次|完整單元測試集只跑一次/;
  for (const block of verify) {
    assert.match(block, refuses, "every level, in every locale, refuses the full suite in words");
    assert.doesNotMatch(block, asks, "and no level asks for a whole-tree run");
  }
});

test("every document that names npm test names CI as its owner", () => {
  // An instruction-shaped doc is how an agent learns a command. A file that
  // mentions the suite without saying the agent never runs it is the drift.
  const owned = /(Never run the full suite|never run the full suite|is never run locally|Agents never run it|agents never run it|CI's\s+command|CI is the whole-tree gate|CI runs the full suite|the full suite, which CI runs|the full-suite gate CI runs|CI 的门禁|由 CI 运行|CI 每次推送都会跑|本地不跑|本地绝不运行|本地都不跑)/;
  const checked = [];
  for (const rel of [...markdownFiles(join(ROOT, "docs")), "README.md", "CONTRIBUTING.md", "AGENTS.md"]) {
    const text = read(rel);
    if (!text.includes("npm test")) continue;
    checked.push(rel);
    assert.match(text, owned, `${rel} names \`npm test\` without saying the agent never runs it`);
  }
  assert.ok(checked.length >= 8, `the sweep is expected to cover the guides that name the suite, got ${checked.length}: ${checked.join(", ")}`);
});
