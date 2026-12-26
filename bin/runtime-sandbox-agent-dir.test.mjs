import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { sandboxAgentDir } from "./runtime.mjs";

test("sandbox agent directory follows PI_AGENT_HOME", () => {
  assert.equal(
    sandboxAgentDir({ PI_AGENT_HOME: "/custom/home", HOME: "/ignored/home" }),
    path.join("/custom/home", ".pi", "agent"),
  );
});

test("sandbox agent directory follows HOME when PI_AGENT_HOME is unset", () => {
  assert.equal(
    sandboxAgentDir({ HOME: "/custom/home" }),
    path.join("/custom/home", ".pi", "agent"),
  );
});

test("explicit PI_CODING_AGENT_DIR takes precedence and expands against the configured home", () => {
  assert.equal(
    sandboxAgentDir({
      PI_AGENT_HOME: "/custom/home",
      PI_CODING_AGENT_DIR: "~/.pi/custom-agent",
    }),
    path.join("/custom/home", ".pi", "custom-agent"),
  );
});
