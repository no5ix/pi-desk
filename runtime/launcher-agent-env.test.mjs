// The trusted child launcher builds every session executor's Seatbelt layer
// from PI_DESK_SANDBOX_AGENT_DIR (shared-session-storage denials, the agent-dir
// overlap check, profile/broker delegate denials). workerSafeEnvironment never
// carries that variable — spawnRuntimeWorker mints it for the launcher env — so
// launcherEnvironment must add it explicitly. Measured without it: a session
// executor wrote into ~/.pi/agent/sessions (integration probe).
import test from "node:test";
import assert from "node:assert/strict";

import { launcherEnvironment } from "../bin/runtime.mjs";
import { defaultHome } from "../lib/sandbox/core.mjs";

const KEYS = ["PI_DESK_SANDBOX_AGENT_DIR", "PI_CODING_AGENT_DIR", "HOME", "PI_AGENT_HOME", "SSH_AUTH_SOCK", "PI_WEB_WORKTREE_BASE_SUFFIX", "ANTHROPIC_API_KEY"];

function withCleanEnv(body) {
  const saved = {};
  for (const key of KEYS) saved[key] = process.env[key];
  for (const key of KEYS) delete process.env[key];
  try {
    return body();
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test("launcher environment carries an explicit agent dir", () => {
  withCleanEnv(() => {
    const env = launcherEnvironment({ PI_DESK_SANDBOX_AGENT_DIR: "/custom/agent" });
    assert.equal(env.PI_DESK_SANDBOX_AGENT_DIR, "/custom/agent");
  });
});

test("launcher environment expands PI_CODING_AGENT_DIR", () => {
  withCleanEnv(() => {
    process.env.HOME = "/Users/tester";
    const env = launcherEnvironment({ PI_CODING_AGENT_DIR: "~/custom-agent" });
    assert.equal(env.PI_DESK_SANDBOX_AGENT_DIR, "/Users/tester/custom-agent");
  });
});

test("launcher environment falls back to the default agent dir", () => {
  withCleanEnv(() => {
    process.env.HOME = "/Users/tester";
    const env = launcherEnvironment({});
    assert.equal(env.PI_DESK_SANDBOX_AGENT_DIR, join2(defaultHome(), ".pi", "agent"));
    assert.equal(env.PI_DESK_SANDBOX_AGENT_DIR, "/Users/tester/.pi/agent");
  });
});

test("launcher environment still strips credentials and keeps the passthroughs", () => {
  withCleanEnv(() => {
    process.env.HOME = "/Users/tester";
    const env = launcherEnvironment({
      ANTHROPIC_API_KEY: "sk-test",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      PI_WEB_WORKTREE_BASE_SUFFIX: "-wt",
      PI_DESK_SANDBOX_AGENT_DIR: "/custom/agent",
    });
    assert.equal(env.ANTHROPIC_API_KEY, undefined, "credential markers stay stripped");
    assert.equal(env.SSH_AUTH_SOCK, "/tmp/ssh.sock");
    assert.equal(env.PI_WEB_WORKTREE_BASE_SUFFIX, "-wt");
    assert.equal(env.PI_DESK_SANDBOX_AGENT_DIR, "/custom/agent");
  });
});

function join2(a, b, c) {
  return `${a}/${b}/${c}`;
}