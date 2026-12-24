import { scrubGitShimFromPath } from "../../scripts/test-git.mjs";
scrubGitShimFromPath();

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pushPreflightBlockMessage } from "./git-push-preflight.mjs";

const SHA_REMOTE = "1111111111111111111111111111111111111111";
const SHA_LOCAL = "2222222222222222222222222222222222222222";

// A fake Git that answers exactly the calls the gate is allowed to make, and
// records them, so a test can prove both the verdict and the questions asked.
function fakeGit(state) {
  const calls = [];
  const run = (argv) => {
    calls.push(argv.join(" "));
    const fail = (status) => { const error = new Error("git exited " + status); error.status = status; throw error; };
    if (argv[0] === "symbolic-ref") { if (!state.branch) fail(1); return state.branch + "\n"; }
    if (argv[0] === "rev-parse" && argv[1] === "--symbolic-full-name") {
      if (!state.upstream) fail(128);
      return state.upstream + "\n";
    }
    if (argv[0] === "rev-parse") { if (!state.localSha) fail(1); return state.localSha + "\n"; }
    if (argv[0] === "ls-remote") {
      if (state.remoteUnreachable) fail(128);
      return state.remoteSha ? state.remoteSha + "\t" + argv[2] + "\n" : "";
    }
    if (argv[0] === "merge-base") {
      if (state.ancestor === "ff") return "";
      if (state.ancestor === "non") fail(1);
      if (state.ancestor === "missing") fail(128);
      const error = new Error("git timed out"); error.signal = "SIGTERM"; throw error;
    }
    fail(1);
  };
  return { run, calls };
}

const PUSH = ["push", "origin", "HEAD:refs/heads/parent-session"];
const base = { branch: "main", localSha: SHA_LOCAL, remoteSha: SHA_REMOTE, ancestor: "non" };

test("a plain non-fast-forward push is blocked before Git runs", async () => {
  for (const ancestor of ["non", "missing"]) {
    const git = fakeGit({ ...base, ancestor });
    assert.match(await pushPreflightBlockMessage(PUSH, { runGit: git.run }),
      /non-fast-forward updates are blocked/, ancestor);
  }
});

test("a fast-forward push and a branch creation are not blocked", async () => {
  const fastForward = fakeGit({ ...base, ancestor: "ff" });
  assert.equal(await pushPreflightBlockMessage(PUSH, { runGit: fastForward.run }), null);
  const creation = fakeGit({ ...base, remoteSha: "" });
  assert.equal(await pushPreflightBlockMessage(PUSH, { runGit: creation.run }), null);
  assert.equal(creation.calls.some((call) => call.startsWith("merge-base")), false,
    "a ref the remote does not have is a creation, not an update");
});

test("the gate judges the remote ref argv names", async () => {
  const git = fakeGit(base);
  await pushPreflightBlockMessage(PUSH, { runGit: git.run });
  assert.ok(git.calls.some((call) => call === "ls-remote origin refs/heads/parent-session"),
    git.calls.join("\n"));
});

test("a refspec with no destination names the source branch, and a short destination is a branch", async () => {
  const sameName = fakeGit(base);
  assert.match(await pushPreflightBlockMessage(["push", "origin", "refs/heads/parent-session"], { runGit: sameName.run }),
    /non-fast-forward/);
  assert.ok(sameName.calls.includes("ls-remote origin refs/heads/parent-session"), sameName.calls.join("\n"));
  const short = fakeGit(base);
  await pushPreflightBlockMessage(["push", "origin", "HEAD:parent-session"], { runGit: short.run });
  assert.ok(short.calls.includes("ls-remote origin refs/heads/parent-session"), short.calls.join("\n"));
});

test("a plain push follows the branch's upstream ref", async () => {
  const upstream = fakeGit({ ...base, upstream: "origin/reported" });
  assert.match(await pushPreflightBlockMessage(["push", "origin"], { runGit: upstream.run }), /non-fast-forward/);
  assert.ok(upstream.calls.includes("ls-remote origin refs/heads/reported"), upstream.calls.join("\n"));
  const noUpstream = fakeGit(base);
  assert.match(await pushPreflightBlockMessage(["push"], { runGit: noUpstream.run }), /non-fast-forward/);
  assert.ok(noUpstream.calls.includes("ls-remote origin refs/heads/main"), noUpstream.calls.join("\n"));
});

test("a detached HEAD, an upstream on another remote, and an unreachable remote do not block", async () => {
  const detached = fakeGit({ ...base, branch: "" });
  assert.equal(await pushPreflightBlockMessage(["push", "origin"], { runGit: detached.run }), null);
  const otherRemote = fakeGit({ ...base, upstream: "upstream-main/reported" });
  assert.equal(await pushPreflightBlockMessage(["push", "origin"], { runGit: otherRemote.run }), null);
  const unreachable = fakeGit({ ...base, remoteUnreachable: true });
  assert.equal(await pushPreflightBlockMessage(PUSH, { runGit: unreachable.run }), null,
    "the remote's own refusal and Git's error stay the answer");
});

test("tag replacement and non-branch refs answer with the hook's own sentences", async () => {
  const tag = fakeGit(base);
  assert.match(await pushPreflightBlockMessage(["push", "origin", "HEAD:refs/tags/v1"], { runGit: tag.run }),
    /replacing an existing tag is blocked/);
  const notes = fakeGit(base);
  assert.match(await pushPreflightBlockMessage(["push", "origin", "HEAD:refs/notes/commits"], { runGit: notes.run }),
    /only branches and tags may be pushed/);
  const newTag = fakeGit({ ...base, remoteSha: "" });
  assert.equal(await pushPreflightBlockMessage(["push", "origin", "HEAD:refs/tags/v1"], { runGit: newTag.run }), null);
});

test("a push shape the gate cannot name is left to Git and the remote", async () => {
  for (const args of [
    ["push", "--all", "origin"], ["push", "--tags", "origin"], ["push", "--follow-tags", "origin"],
    ["push", "--repo=/tmp/evil", "origin", "main"], ["push", "--frobnicate", "origin", "main"],
    ["push", "origin", "refs/heads/*:refs/remotes/origin/*"],
    ["push", "origin", "1234567890abcdef1234567890abcdef12345678"],
    ["status", "--short"],
  ]) {
    const git = fakeGit(base);
    assert.equal(await pushPreflightBlockMessage(args, { runGit: git.run }), null, args.join(" "));
  }
});


test("a remote name shaped as a Git option never reaches the broker's argv", async () => {
  // `git ls-remote --upload-pack=/tmp/evil <repo>` runs that path as the
  // remote's upload-pack. The refspec-after-`--` shape makes the option text a
  // positional, so the gate must refuse it before it asks Git anything.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-push-argv-"));
  const repo = path.join(root, "repo");
  const marker = path.join(root, "executed");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(marker + ".sh", "#!/bin/sh\ntouch " + marker + "\n");
  fs.chmodSync(marker + ".sh", 0o700);
  const git = (argv) => execFileSync("git", argv, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    for (const argv of [
      ["init", "-q", repo],
      ["-C", repo, "config", "user.email", "t@example.invalid"],
      ["-C", repo, "config", "user.name", "t"],
    ]) execFileSync("git", argv, { stdio: "pipe" });
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git(["add", "a.txt"]);
    git(["commit", "-qm", "one"]);
    git(["branch", "-M", "main"]);
    for (const args of [
      ["push", "--", "--upload-pack=" + marker + ".sh"],
      ["push", "--", "--receive-pack=" + marker + ".sh"],
      ["push", "origin", "HEAD:refs/heads/-b"],
      ["push", "origin", "HEAD:refs/heads/with space"],
    ]) {
      assert.equal(await pushPreflightBlockMessage(args, { runGit: git }), null, args.join(" "));
      assert.equal(fs.existsSync(marker), false, "the option-shaped name must never be executed: " + args.join(" "));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a merge-base that never answers is not a verdict", async () => {
  const git = fakeGit({ ...base, ancestor: "timeout" });
  assert.equal(await pushPreflightBlockMessage(PUSH, { runGit: git.run }), null);
});

test("a leading -c option is read the same way as the argv policy reads it", async () => {
  const git = fakeGit(base);
  assert.match(await pushPreflightBlockMessage(
    ["-c", "user.name=Pi", "--no-pager", "push", "-q", "origin", "HEAD:refs/heads/parent-session"],
    { runGit: git.run }), /non-fast-forward/);
  assert.ok(git.calls.includes("ls-remote origin refs/heads/parent-session"), git.calls.join("\n"));
});
