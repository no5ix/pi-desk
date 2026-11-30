import assert from "node:assert/strict";
import test from "node:test";
import { isSessionCwdAvailable } from "./session-runtime-availability.ts";

test("a missing session cwd remains readable but cannot start a runtime", () => {
  assert.equal(isSessionCwdAvailable("/deleted/worktree", () => false), false);
});

test("an existing directory can start a session runtime", () => {
  assert.equal(isSessionCwdAvailable("/existing/project", () => true), true);
});

test("legacy sessions without a cwd retain the default runtime behavior", () => {
  assert.equal(isSessionCwdAvailable(undefined, () => false), true);
  assert.equal(isSessionCwdAvailable("", () => false), true);
});

test("a cwd that exists as a file is not a valid runtime directory", () => {
  assert.equal(isSessionCwdAvailable("/tmp/not-a-directory", () => false), false);
});
