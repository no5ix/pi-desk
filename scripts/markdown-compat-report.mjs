#!/usr/bin/env node
/**
 * The Markdown compatibility report.
 *
 * Runs every imported upstream scenario through this app's command layer and
 * prints the table: feature, scenarios, passed, failed, intentional differences.
 * Failures are listed with the document diff, because a count without the cases
 * is a number nobody can act on.
 *
 *   node scripts/markdown-compat-report.mjs            # the table
 *   node scripts/markdown-compat-report.mjs --failures # table plus every failure
 */

import { runLinkCase, runSlugCase, runUpstreamScenario } from "../lib/editor/markdown/upstream/upstream-adapter.mjs";
import { HAND_PORTED_SCENARIOS } from "../lib/editor/markdown/upstream/upstream-exceptions.mjs";
import { UPSTREAM_LINK_CASES, UPSTREAM_SCENARIOS, UPSTREAM_SLUG_CASES } from "../lib/editor/markdown/upstream/upstream-scenarios.mjs";

const FEATURES = [
  ["listEditing.test.ts", "List editing"],
  ["listEditing.fallback.test.ts", "List editing (fallback)"],
  ["listRenumbering.test.ts", "List renumbering"],
  ["formatting.test.ts", "Formatting"],
  ["blockquoteEditing.test.ts", "Blockquotes"],
  ["tableFormatter.test.ts", "Tables"],
  ["toc.test.ts", "Table of contents"],
  ["slug", "Slugification"],
  ["link", "Link recognition"],
];

const featureOf = (source) => {
  const file = source.split("/").pop();
  return FEATURES.find(([key]) => key === file)?.[1] ?? file;
};

const rows = new Map();
const failures = [];
const tally = (feature, outcome, scenario, detail) => {
  const row = rows.get(feature) ?? { total: 0, passed: 0, failed: 0, skipped: 0, fork: 0 };
  row.total += 1;
  if (outcome === "passed") row.passed += 1;
  if (outcome === "skipped") row.skipped += 1;
  if (outcome === "fork") {
    row.passed += 1;
    row.fork += 1;
  }
  if (outcome === "failed") {
    row.failed += 1;
    failures.push({ feature, scenario, detail });
  }
  rows.set(feature, row);
};

for (const scenario of [...UPSTREAM_SCENARIOS, ...HAND_PORTED_SCENARIOS]) {
  const result = runUpstreamScenario(scenario);
  const feature = featureOf(scenario.source);
  if (result.unsupported.length > 0) {
    tally(feature, "skipped", scenario, result.unsupported.join("; "));
    continue;
  }
  const ok = result.textMatches && result.selectionMatches && result.activeMatches && result.unhandled.length === 0;
  const detail = [
    result.textMatches ? null : `document\n  expected:\n${result.expectedLines.map((l) => `    ${JSON.stringify(l)}`).join("\n")}\n  actual:\n${result.lines.map((l) => `    ${JSON.stringify(l)}`).join("\n")}`,
    result.selectionMatches ? null : `selection expected (${result.expected.start.line},${result.expected.start.column})..(${result.expected.end.line},${result.expected.end.column}) actual (${result.selection.start.line},${result.selection.start.column})..(${result.selection.end.line},${result.selection.end.column})`,
    result.activeMatches ? null : `caret expected (${result.expected.active.line},${result.expected.active.column}) actual (${result.selection.active.line},${result.selection.active.column})`,
    result.unhandled.length > 0 ? `unhandled editor command: ${result.unhandled.join(", ")}` : null,
  ].filter(Boolean).join("\n");
  if (ok) tally(feature, result.scoredAgainstFork ? "fork" : "passed", scenario, detail);
  else tally(feature, "failed", scenario, detail);
}

for (const slugCase of UPSTREAM_SLUG_CASES) {
  const result = runSlugCase(slugCase);
  if (result.unsupported) {
    tally("Slugification", "skipped", { id: `slugify(${slugCase.mode}) ${slugCase.raw}` }, result.unsupported);
    continue;
  }
  tally("Slugification", result.matches ? "passed" : "failed",
    { id: `slugify(${slugCase.mode}) ${slugCase.raw}` },
    `expected ${JSON.stringify(result.expected)}, actual ${JSON.stringify(result.actual)}`);
}

for (const linkCase of UPSTREAM_LINK_CASES) {
  const result = runLinkCase(linkCase);
  tally("Link recognition", result.matches ? "passed" : "failed",
    { id: `isSingleLink ${JSON.stringify(linkCase.text)}` },
    `expected ${result.expected}, actual ${result.actual}`);
}

console.log("| Feature | Upstream scenarios | Passed | Failed | Intentional differences |");
console.log("|---|---:|---:|---:|---|");
const totals = { total: 0, passed: 0, failed: 0, skipped: 0, fork: 0 };
for (const [, label] of FEATURES) {
  const row = rows.get(label);
  if (!row) continue;
  for (const key of Object.keys(totals)) totals[key] += row[key];
  console.log(`| ${label} | ${row.total} | ${row.passed} | ${row.failed} | ${row.fork} intentional, ${row.skipped} not representable |`);
}
console.log(`| **All** | **${totals.total}** | **${totals.passed}** | **${totals.failed}** | **${totals.fork} intentional, ${totals.skipped} not representable** |`);

if (process.argv.includes("--failures") && failures.length > 0) {
  console.log("\n=== failures ===");
  for (const failure of failures) {
    console.log(`\n[${failure.feature}] ${failure.scenario.id}\n${failure.detail}`);
  }
}
