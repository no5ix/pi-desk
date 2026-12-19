import test from "node:test";
import assert from "node:assert/strict";
import { validateGitCommand } from "./git-command-policy.mjs";

test("ordinary Git operations are allowed", () => {
  for (const args of [
    ["status","--short"],["add","-A"],["commit","-m","save"],["push","origin","HEAD"],
    ["fetch","--all","--prune"],["pull","--rebase"],["rebase","main"],["merge","main"],
    ["branch","-d","merged-branch"],["-c","user.name=Pi","commit","-m","save"],
    ["config","--local","user.email","pi@example.invalid"],["config","--local","core.bare","false"],["-c","core.bare=false","status"],["--no-pager","log","-5"],
    ["worktree","list","--porcelain"],["reset","--hard","HEAD"],["clean","-fdx"],
    ["tag","-d","old-tag"],["branch","-m","renamed-branch"],["stash","clear"],
  ]) assert.deepEqual(validateGitCommand(args), { ok: true }, args.join(" "));
});

test("repository redirection and executable/config injection are rejected", () => {
  for (const args of [
    ["-C","/tmp/other","status"],["--git-dir=/tmp/other/.git","status"],
    ["--work-tree=/tmp/other","status"],["--exec-path=/tmp/evil","status"],
    ["--config-env=core.hooksPath=EVIL","status"],["-c","core.hooksPath=/tmp/evil","status"],
    ["-c","core.sshCommand=evil","push"],["-c","alias.co=!touch /tmp/pwned","co"],
    ["-c","filter.foo.clean=evil","add","."],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("force pushes and remote ref deletion are rejected", () => {
  for (const args of [
    ["push","--force","origin","HEAD"],["push","-f","origin","HEAD"],
    ["push","--force-with-lease","origin","HEAD"],["push","--force-with-lease=refs/heads/main","origin","HEAD"],
    ["push","origin","+HEAD:refs/heads/main"],["push","origin",":refs/heads/main"],
    ["push","origin","--delete","main"],["push","origin","-d","main"],
    ["push","--mirror","origin"],["push","--prune","origin"],["push","--no-verify","origin","HEAD"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("force deletion and host-owned worktree mutations are rejected", () => {
  for (const args of [
    ["branch","-D","main"],["branch","--delete","--force","main"],["branch","-f","main","HEAD"],
    ["branch","-M","old","main"],["checkout","-B","main","HEAD"],["switch","-C","main","HEAD"],
    ["worktree","add","../other"],["worktree","remove","../other"],["worktree","prune"],["worktree","repair"],
    ["update-ref","-d","refs/heads/main"],["symbolic-ref","HEAD","refs/heads/main"],
    ["gc","--prune=now"],["pack-refs","--all"],["send-pack","origin","HEAD"],["fast-import"],["reflog","expire","--all"],["reflog","delete","HEAD"],
    ["tag","--force","release"],["worktree","lock","../other"],["worktree","unlock","../other"],
    ["merge","-s","custom-shell-strategy","main"],["rebase","--strategy=custom-shell-strategy","main"],
    ["bisect","run","./test.sh"],
    ["submodule","foreach","touch /tmp/pwned"],["rebase","--exec","touch /tmp/pwned","main"],
    ["grep","--open-files-in-pager=sh","needle"],["diff","--ext-diff"],["show","--textconv"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("unsafe Git configuration scopes and execution keys are rejected", () => {
  for (const args of [
    ["config","--system","user.name","Pi"],["config","--file","/tmp/other","user.name","Pi"],
    ["config","--local","core.hooksPath","/tmp/hooks"],["config","--local","alias.co","!echo unsafe"],
    ["config","--local","filter.secret.clean","cat"],["config","--local","diff.foo.command","sh"],
    ["config","--local","merge.foo.driver","sh"],["config","--local","credential.helper","store"],
    ["config","--local","submodule.foo.update","!touch /tmp/pwned"],
    ["config","--local","diff.foo.textconv","sh"],["config","--local","core.worktree","/tmp/other"],
    ["config","--local","protocol.ext.allow","always"],["config","--local","merge.default","custom-strategy"],
    ["config","--local","pull.twohead","custom-strategy"],["config","--local","extensions.worktreeConfig","true"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("aliases and external Git subcommands are rejected", () => {
  assert.equal(validateGitCommand(["co"]).ok, false);
  assert.equal(validateGitCommand(["unknown-helper","arg"]).ok, false);
  assert.deepEqual(validateGitCommand(["--version"]), { ok: true });
});
