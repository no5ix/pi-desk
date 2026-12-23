import test from "node:test";
import assert from "node:assert/strict";
import { buildGitHubSshArguments, parseGitSshArguments, validateSshAuthSock } from "./git-transport-policy.mjs";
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
  assert.ok(args.includes("UserKnownHostsFile=/Users/test/.ssh/known_hosts"));
  assert.equal(args.at(-2), "git@github.com");
});

const fakeLstat = (entries) => (p) => entries[p];
const sock = (uid, mode) => ({ isSocket: () => true, isDirectory: () => false, isSymbolicLink: () => false, uid, mode });
const dir = (uid, mode) => ({ isSocket: () => false, isDirectory: () => true, isSymbolicLink: () => false, uid, mode });
test("validateSshAuthSock accepts the launchd 0666 socket in a private parent", () => {
  const entries = { "/var/run/com.apple.launchd.X/Listeners": sock(501, 0o666), "/var/run/com.apple.launchd.X": dir(501, 0o700) };
  assert.equal(validateSshAuthSock("/var/run/com.apple.launchd.X/Listeners", fakeLstat(entries), 501), "/var/run/com.apple.launchd.X/Listeners");
});
test("validateSshAuthSock rejects world-accessible parents, foreign owners and non-sockets", () => {
  assert.throws(() => validateSshAuthSock("/tmp/agent.sock", fakeLstat({ "/tmp/agent.sock": sock(501, 0o666), "/tmp": dir(501, 0o777) }), 501), /parent/);
  assert.throws(() => validateSshAuthSock("/private/agent.sock", fakeLstat({ "/private/agent.sock": sock(0, 0o600), "/private": dir(0, 0o755) }), 501), /different user/);
  assert.throws(() => validateSshAuthSock("/private/agent.sock", fakeLstat({ "/private/agent.sock": dir(501, 0o600), "/private": dir(501, 0o700) }), 501), /not a socket/);
});
