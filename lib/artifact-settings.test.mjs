import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isArtifactsPromptEnabled, writeArtifactsPromptEnabled } from "./artifact-settings.ts";

test("artifact prompt preference persists in the central config", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-config-"));
  const path = join(root, "pi-desk-conf.json");
  const previous = process.env.PI_DESK_CONFIG_PATH;
  process.env.PI_DESK_CONFIG_PATH = path;
  t.after(() => { if (previous === undefined) delete process.env.PI_DESK_CONFIG_PATH; else process.env.PI_DESK_CONFIG_PATH = previous; rmSync(root, { recursive: true, force: true }); });
  assert.equal(isArtifactsPromptEnabled(), true);
  assert.equal(writeArtifactsPromptEnabled(false), false);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).artifacts, { promptEnabled: false });
  assert.equal(writeArtifactsPromptEnabled(true), true);
});
test("a malformed config does not silently disable artifact prompts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-config-broken-"));
  const path = join(root, "pi-desk-conf.json");
  writeFileSync(path, "{not json");
  assert.equal(isArtifactsPromptEnabled(path), true);
  rmSync(root, { recursive: true, force: true });
});
