import test from "node:test";
import assert from "node:assert/strict";
import { describePushUpdates, validateGitCommand } from "./git-command-policy.mjs";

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
    ["-c","sequence.editor=sh -c unsafe","rebase","-i","main"],
    ["-c","interactive.diffFilter=sh -c unsafe","add","-p"],
    ["-c","gpg.ssh.program=/tmp/evil","commit","-S"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("git clone cannot inject executable, filter, or credential configuration", () => {
  for (const args of [
    ["clone", "--config", "filter.foo.smudge=touch /tmp/pwned", "https://example.invalid/repo"],
    ["clone", "--config=credential.helper=/tmp/evil", "https://example.invalid/repo"],
    ["clone", "-c", "core.hooksPath=/tmp/hooks", "https://example.invalid/repo"],
    ["clone", "-cfilter.foo.process=evil", "https://example.invalid/repo"],
    ["clone", "--config", "alias.co=!touch /tmp/pwned", "https://example.invalid/repo"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
  assert.deepEqual(validateGitCommand(["clone", "--config", "core.autocrlf=true", "https://example.invalid/repo"]), { ok: true });
});

test("custom Git transport executable overrides are rejected in every supported form", () => {
  for (const args of [
    ["fetch","--upload-pack=/tmp/evil","/tmp/local-repo"],
    ["fetch","--upload-pack","/tmp/evil","/tmp/local-repo"],
    ["pull","--upload-pack=/tmp/evil","origin","main"],
    ["pull","--upload-pack","/tmp/evil","origin","main"],
    ["clone","--upload-pack=/tmp/evil","/tmp/source","/tmp/target"],
    ["clone","--upload-pack","/tmp/evil","/tmp/source","/tmp/target"],
    ["clone","-u","/tmp/evil","/tmp/source","/tmp/target"],
    ["clone","-u/tmp/evil","/tmp/source","/tmp/target"],
    ["push","--receive-pack=/tmp/evil","origin","HEAD"],
    ["push","--receive-pack","/tmp/evil","origin","HEAD"],
    ["push","--exec=/tmp/evil","origin","HEAD"],
    ["push","--exec","/tmp/evil","origin","HEAD"],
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
    ["config","--local","sequence.editor","sh -c unsafe"],
    ["config","--local","interactive.diffFilter","sh -c unsafe"],
    ["config","--local","gpg.ssh.program","/tmp/evil"],
    ["config","--local","gpg.x509.program","/tmp/evil"],
    ["config","--local","man.viewer","unsafe"],
    ["config","--local","man.html.cmd","unsafe"],
    ["config","--local","web.browser","unsafe"],
  ]) assert.equal(validateGitCommand(args).ok, false, args.join(" "));
});

test("aliases and external Git subcommands are rejected", () => {
  assert.equal(validateGitCommand(["co"]).ok, false);
  assert.equal(validateGitCommand(["unknown-helper","arg"]).ok, false);
  assert.deepEqual(validateGitCommand(["--version"]), { ok: true });
});

test("the push preflight names the refs argv intends to move", () => {
  assert.deepEqual(describePushUpdates(["push","origin","HEAD:refs/heads/parent-session"]),
    { remote: "origin", updates: [{ local: "HEAD", remoteRef: "refs/heads/parent-session" }] });
  assert.deepEqual(describePushUpdates(["-c","user.name=Pi","--no-pager","push","-q","origin","main"]),
    { remote: "origin", updates: [{ local: "main", remoteRef: null }] },
    "the leading options are split the same way the argv policy splits them");
  assert.deepEqual(describePushUpdates(["push"]),
    { remote: "origin", updates: [{ local: null, remoteRef: null }] });
  assert.deepEqual(describePushUpdates(["push","upstream","a:b","c:d"]),
    { remote: "upstream", updates: [{ local: "a", remoteRef: "b" }, { local: "c", remoteRef: "d" }] });
  assert.deepEqual(describePushUpdates(["push","origin","--","main"]),
    { remote: "origin", updates: [{ local: "main", remoteRef: null }] });
  // A shape with no ref the broker can name is declined, never guessed.
  for (const args of [
    ["status"],["push","--all","origin"],["push","--tags","origin"],["push","--follow-tags","origin"],
    ["push","--repo=/tmp/evil","origin","main"],["push","--frobnicate","origin","main"],
    ["push","origin","refs/heads/*:refs/remotes/origin/*"],
    ["push","origin","1234567890abcdef1234567890abcdef12345678"],
    ["-c","core.sshCommand=evil","push","origin","main"],
  ]) assert.equal(describePushUpdates(args), null, args.join(" "));
  assert.equal(validateGitCommand(["-c","core.sshCommand=evil","push","origin","main"]).ok, false,
    "the dangerous -c is refused in both views of the same argv");
});
