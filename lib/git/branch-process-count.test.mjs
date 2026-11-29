import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createJiti } from "jiti";

/**
 * Listing the branches is a handful of processes, not a hundred.
 *
 * The branch list is the Git panel's opening list, and it used to ask `git` four
 * questions per branch — `git rev-parse --verify` twice and `git rev-list
 * --count` twice for the ahead/behind counts, `git config --get branch.<name>.*`
 * twice more for an upstream the listing already carried. A repository of a
 * hundred branches paid four hundred process starts to open a panel, which is why
 * the panel felt heavy on a big repository and light on a small one.
 *
 * The shim on `PATH` counts the processes the app really starts, because the
 * numbers that matter are the ones the browser never sees.
 */

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GitService } = await jiti.import("@/lib/git/git-service.ts");

const GIT_ENV = {
  ...process.env,
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let shimDir = "";
let tracePath = "";
let baseEnvPath = "";
let nodeFs;

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();

before(async () => {
  nodeFs = await import("node:fs").then((m) => m.default ?? m);
  baseEnvPath = process.env.PATH ?? "";
  shimDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-branch-count-")));
  tracePath = path.join(shimDir, "trace.log");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { env: { PATH: baseEnvPath } }).toString().trim();
  await fs.writeFile(
    path.join(shimDir, "git"),
    `#!/bin/sh\nprintf 'git %s\\n' "$*" >> ${JSON.stringify(tracePath)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  await fs.chmod(path.join(shimDir, "git"), 0o755);
  process.env.PATH = `${shimDir}:${baseEnvPath}`;
  await fs.writeFile(tracePath, "");
});

after(async () => {
  process.env.PATH = baseEnvPath;
  await fs.rm(shimDir, { recursive: true, force: true });
});

const startTrace = () => {
  nodeFs.writeFileSync(tracePath, "");
};

const traceCalls = () =>
  nodeFs.readFileSync(tracePath, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);

describe("a branch list costs a handful of processes, not one per branch", () => {  it("reads the tracking and the counts from the listing it already made", async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-branch-count-repo-")));
    const origin = path.join(base, "origin.git");
    const repo = path.join(base, "work");
    await fs.mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "--bare", "--initial-branch=main", "--quiet", origin], { env: GIT_ENV });
    git(repo, "init", "--initial-branch=main", "--quiet");
    git(repo, "config", "user.email", "t@example.invalid");
    git(repo, "config", "user.name", "Test");
    await fs.writeFile(path.join(repo, "file.txt"), "one\n");
    git(repo, "add", "file.txt");
    git(repo, "commit", "-m", "one", "--quiet");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "-u", "origin", "main");

    // Six tracked branches, one behind, one ahead, one untracked whose name
    // matches a remote branch (so the panel infers the upstream), one with nothing.
    for (const name of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
      git(repo, "checkout", "-q", "-b", name);
      git(repo, "push", "-q", "-u", "origin", name);
    }

    // `beta` is one commit behind its upstream: the commit is pushed, then the
    // local branch is wound back.
    git(repo, "checkout", "-q", "beta");
    await fs.writeFile(path.join(repo, "remote-only.txt"), "on the remote\n");
    git(repo, "add", "remote-only.txt");
    git(repo, "commit", "-m", "remote only", "--quiet");
    git(repo, "push", "-q", "origin", "beta");
    git(repo, "reset", "-q", "--hard", "HEAD~1");

    // `gamma` is one commit ahead of its upstream: committed, never pushed.
    git(repo, "checkout", "-q", "gamma");
    await fs.writeFile(path.join(repo, "local-only.txt"), "not pushed\n");
    git(repo, "add", "local-only.txt");
    git(repo, "commit", "-m", "local only", "--quiet");

    // `noup` exists on the remote but has no upstream configured: the panel
    // infers it from the remote's branch names, and must count the pair itself.
    git(repo, "checkout", "-q", "main");
    git(repo, "checkout", "-q", "-b", "noup");
    git(repo, "push", "-q", "origin", "noup");

    git(repo, "checkout", "-q", "-b", "plain-local");
    git(repo, "checkout", "-q", "main");

    const service = new GitService({
      workTreeRoot: repo,
      gitDir: path.join(repo, ".git"),
      commonDir: path.join(repo, ".git"),
    });

    startTrace();
    const branches = await service.getBranches();
    const processes = traceCalls();

    // The numbers the reader sees, unchanged by the fewer processes.
    const main = branches.find((branch) => branch.name === "main");
    assert.equal(main.upstream, "origin/main");
    assert.equal(main.ahead, 0);
    assert.equal(main.behind, 0);
    const beta = branches.find((branch) => branch.name === "beta");
    assert.equal(beta.upstream, "origin/beta");
    assert.equal(beta.behind, 1, "a branch behind its upstream says so");
    assert.equal(beta.ahead, 0);
    const gamma = branches.find((branch) => branch.name === "gamma");
    assert.equal(gamma.upstream, "origin/gamma");
    assert.equal(gamma.ahead, 1, "a branch ahead of its upstream says so");
    assert.equal(gamma.behind, 0);
    const noup = branches.find((branch) => branch.name === "noup");
    assert.equal(noup.upstream, "origin/noup", "the upstream git does not track is inferred");
    const plain = branches.find((branch) => branch.name === "plain-local");
    assert.equal(plain.upstream, undefined, "a branch with nothing to compare names nothing");

    // And the way there: no per-branch config lookup, no per-branch rev-parse, and
    // a process count that does not move with the number of branches.
    assert.equal(
      processes.filter((argv) => argv.includes("config --get branch.")).length,
      0,
      `the config of every branch is read in two calls, not two per branch:\n${processes.join("\n")}`,
    );
    assert.equal(
      processes.filter((argv) => argv.includes("rev-parse --verify")).length,
      0,
      "the refs the counts compare are verified by the comparison itself",
    );
    const trackedCount = processes.filter((argv) => argv.includes("rev-list --count")).length;
    assert.ok(trackedCount <= 2, `at most the inferred upstreams are compared, saw:\n${processes.join("\n")}`);
    assert.ok(
      processes.length <= 14,
      `a branch list of ${branches.length} branches in ${processes.length} processes:\n${processes.join("\n")}`,
    );

    await fs.rm(base, { recursive: true, force: true });
  });
});
