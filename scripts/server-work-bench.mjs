import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

/**
 * What the app's reads cost, on a real repository, with the processes counted.
 *
 * `npm run bench:server` measures the server's side of the panel openings — the
 * directory listing's visibility, the change marks, the repository discovery, the
 * Git panel's opening snapshot, the project list — on this checkout and on
 * synthetic folders (a thousand entries, twenty-four nested checkouts). Every
 * measurement says how many `git` processes it spent, because the processes are
 * what the browser never sees and the machine always pays.
 *
 * It is a measurement, not a test: the numbers are this machine's, and their
 * point is that a change to a cold/warm path can be shown to move them. The
 * browser's own halves (the editor's modules, the paint) are
 * `npm run bench:editor` and the page's `__piPerf.summary()`.
 */

// Every `git` process the app starts, counted for real: a shim earlier on PATH
// than the real git, logging its argv. The modules reach git through
// `child_process`, `spawn`, `execFile` and a promisified reference each, and a
// monkey patch of one of those has already been seen lying about the total. The
// shim counts what the machine actually ran, including what git itself starts.
const runs = [];
const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bench-git-shim-"));
const tracePath = path.join(shimDir, "trace.log");
const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
await fs.writeFile(path.join(shimDir, "git"), `#!/bin/sh\necho "git $*" >> ${JSON.stringify(tracePath)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
await fs.chmod(path.join(shimDir, "git"), 0o755);
process.env.PATH = `${shimDir}:${process.env.PATH}`;
const resetRuns = () => {
  fsSync.writeFileSync(tracePath, "");
  runs.length = 0;
};
const countRuns = () => {
  runs.length = 0;
  for (const line of fsSync.readFileSync(tracePath, "utf8").split("\n")) if (line.trim()) runs.push(line.trim());
  return runs.length;
};
const probeCount = () => countRuns() && runs.filter((argv) => argv.includes("--is-inside-work-tree")).length;
const networkCount = () => runs.filter((argv) => /\s(fetch|ls-remote|push|pull)(\s|$)/.test(argv)).length;

const GIT_ENV = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const gitIn = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });

const jiti = createJiti(process.cwd() + "/scripts/measure.mjs", { tsconfigPaths: true, alias: { "@": process.cwd() } });
const gitChanges = await jiti.import("@/lib/git-changes.ts");
const fileTreeVisibility = await jiti.import("@/lib/file-tree-visibility.ts");
const fileAccess = await jiti.import("@/lib/file-access.ts");
const gitModules = await jiti.import("@/lib/git/test-helpers.mjs");
const { workspace, commands } = await gitModules.loadGitModules();

const ms = (from) => Math.round((performance.now() - from) * 10) / 10;
const row = (label, took, detail = "") =>
  console.log(`  ${label.padEnd(44)} ${`${String(took).padStart(6)}ms`}  ${String(countRuns()).padStart(3)} git  ${detail}`);

const appRepo = process.cwd();
await fileAccess.allowFileRoot(appRepo);
console.log(`repository under test: ${appRepo}`);

console.log("\nthe change marks (the explorer's +/- and file marks)");
gitChanges.invalidateGitChangesCache();
resetRuns();
let from = performance.now();
await gitChanges.getGitStatus(appRepo);
row("cold", ms(from), runs.map((argv) => argv.find((_, i, a) => a[i] === "status" || a[i] === "diff" || a[i] === "rev-parse")).filter((_, i, all) => all.indexOf(all[i]) === i).join(","));
resetRuns();
from = performance.now();
await gitChanges.getGitStatus(appRepo);
row("warm (the memo)", ms(from), "no process: a second panel in the same tick");
resetRuns();
from = performance.now();
await gitChanges.getGitStatus(appRepo, { fresh: true });
row("the reader's refresh (?fresh=1)", ms(from), "asks git, as it must");

console.log("\nthe directory listing's visibility (git check-ignore, git ls-files)");
resetRuns();
from = performance.now();
const names = (await fs.readdir(appRepo)).filter((name) => name !== ".git");
const hidden = await fileTreeVisibility.getFileTreeHiddenReasons(appRepo, names);
hidden("node_modules");
row(`${names.length} entries, this repository`, ms(from), runs.join(" | "));

const wide = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-bench-wide-")));
for (let index = 0; index < 400; index += 1) await fs.mkdir(path.join(wide, `entry-${index}`));
await fs.writeFile(path.join(wide, ".gitignore"), "entry-1\nentry-2\n");
gitIn(wide, "init", "--initial-branch=main", "--quiet");
resetRuns();
from = performance.now();
const wideNames = (await fs.readdir(wide)).filter((name) => name !== ".git");
const wideHidden = await fileTreeVisibility.getFileTreeHiddenReasons(wide, wideNames);
wideHidden("entry-1");
row(`${wideNames.length} entries, a wide folder`, ms(from), `${runs.length} processes, bounded by batches`);

console.log("\nrepository discovery (the panel's switcher list)");
workspace.invalidateGitWorkspace();
resetRuns();
from = performance.now();
const found = await workspace.discoverWorkspaceRepos(appRepo);
row("cold, on a repository root", ms(from), `${found.repos.length} repo(s), ${probeCount()} child probe(s)`);
resetRuns();
from = performance.now();
await workspace.discoverWorkspaceRepos(appRepo);
row("warm", ms(from), "no process at all");

const container = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-bench-container-")));
for (let index = 0; index < 24; index += 1) {
  const dir = path.join(container, `p${index}`);
  await fs.mkdir(dir, { recursive: true });
  gitIn(dir, "init", "--initial-branch=main", "--quiet");
}
for (let index = 0; index < 12; index += 1) await fs.mkdir(path.join(container, `plain-${index}`), { recursive: true });
await fileAccess.allowFileRoot(container);
workspace.invalidateGitWorkspace();
resetRuns();
from = performance.now();
const nested = await workspace.discoverWorkspaceRepos(container);
row("a folder of 24 checkouts + 12 plain", ms(from), `${nested.repos.length} repo(s), ${probeCount()} probes, run together`);

console.log("\nthe Git panel's opening");
const runCommand = (command, params = {}) => commands.runGitCommand({ cwd: appRepo, repoId: appRepo, command, params });
workspace.invalidateGitWorkspace();
gitChanges.invalidateGitChangesCache();
resetRuns();
from = performance.now();
const state = await runCommand("getGitInitialState");
row("opening snapshot, cold", ms(from),
  `${state.branches.ok ? state.branches.data.length : 0} branches, ${networkCount()} network call(s)`);
resetRuns();
from = performance.now();
await runCommand("getGitInitialState");
row("opening snapshot, warm", ms(from), "the service's cache answers");

workspace.invalidateGitWorkspace();
gitChanges.invalidateGitChangesCache();
resetRuns();
from = performance.now();
for (const command of ["getBranches", "getRemoteBranches", "getMergeState", "getRebaseState", "getCherryPickState", "getConflictFiles"]) {
  await runCommand(command);
}
row("the same state as six requests, cold", ms(from), "what the panel used to do");

console.log("\nthe switcher's project list");
workspace.invalidateGitWorkspace();
resetRuns();
from = performance.now();
const projects = await workspace.listProjectRepos();
row("cold", ms(from), `${projects.length} project(s)`);
resetRuns();
from = performance.now();
await workspace.listProjectRepos();
row("warm", ms(from), "the memo answers");

await fs.rm(wide, { recursive: true, force: true });
await fs.rm(container, { recursive: true, force: true });
await fs.rm(shimDir, { recursive: true, force: true });
gitChanges.invalidateGitChangesCache();
workspace.invalidateGitWorkspace();
