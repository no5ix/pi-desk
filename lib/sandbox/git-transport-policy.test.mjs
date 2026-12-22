import test from "node:test";
import assert from "node:assert/strict";
import { buildGitHubSshArguments, parseGitSshArguments } from "./git-transport-policy.mjs";
test("accepts GitHub upload-pack and receive-pack requests", () => {
  assert.deepEqual(parseGitSshArguments(["-o", "SendEnv=GIT_PROTOCOL", "git@github.com", "git-upload-pack 'no5ix/pi-desk.git'"]), {
    host: "github.com", user: "git", service: "git-upload-pack", repositoryPath: "no5ix/pi-desk.git", remoteCommand: "git-upload-pack 'no5ix/pi-desk.git'",
  });
  assert.equal(parseGitSshArguments(["git@github.com", "git-receive-pack 'no5ix/pi-desk.git'"]).service, "git-receive-pack");
});
test("rejects arbitrary hosts, ports, SSH options, and remote commands", () => {
  for (const args of [
    ["git@evil.example", "git-upload-pack 'no5ix/pi-desk.git'"],
    ["-p", "2222", "git@github.com", "git-upload-pack 'no5ix/pi-desk.git'"],
    ["-o", "ProxyCommand=malicious", "git@github.com", "git-upload-pack 'no5ix/pi-desk.git'"],
    ["git@github.com", "sh -c 'id'"],
    ["git@github.com", "git-upload-pack '../../outside.git'"],
    ["git@github.com", "git-upload-pack 'no5ix/pi-desk.git'; id"],
  ]) assert.throws(() => parseGitSshArguments(args));
});
test("builds a fixed host SSH invocation with strict host-key checking", () => {
  const args = buildGitHubSshArguments({ host: "github.com", user: "git", service: "git-upload-pack", repositoryPath: "no5ix/pi-desk.git", remoteCommand: "git-upload-pack 'no5ix/pi-desk.git'" }, "/Users/test");
  assert.ok(args.includes("-F")); assert.ok(args.includes("/dev/null"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("HostbasedAuthentication=no"));
  assert.ok(args.includes("PreferredAuthentications=publickey"));
  assert.ok(args.includes("PasswordAuthentication=no"));
  assert.ok(args.includes("KbdInteractiveAuthentication=no"));
  assert.ok(args.includes("GSSAPIAuthentication=no"));
  assert.ok(args.includes("ForwardAgent=no"));
  assert.ok(args.includes("PermitLocalCommand=no"));
  assert.ok(args.includes("ProxyCommand=none"));
  assert.ok(args.includes("UserKnownHostsFile=/Users/test/.ssh/known_hosts"));
  assert.equal(args.at(-2), "git@github.com");
});
