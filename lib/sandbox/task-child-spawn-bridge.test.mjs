import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

test("trusted task-child bridge survives duplicate module evaluation", async () => {
  const moduleUrl = pathToFileURL(resolve("lib/sandbox/launch.mjs")).href;
  await import(moduleUrl);
  const originalBridge = globalThis.__piDeskTaskChildSpawn;
  assert.equal(typeof originalBridge, "function");

  // A distinct module URL forces a second evaluation, as can happen with
  // separate Next.js/Turbopack module instances or development HMR.
  await import(moduleUrl + "?duplicate-evaluation=1");
  assert.equal(globalThis.__piDeskTaskChildSpawn, originalBridge);
});

test("an unregistered pre-existing task-child bridge is still rejected", async () => {
  const { spawnSync } = await import("node:child_process");
  const moduleUrl = pathToFileURL(resolve("lib/sandbox/launch.mjs")).href;
  const script = [
    'globalThis.__piDeskTaskChildSpawn = () => { throw new Error("untrusted bridge"); };',
    'await import(' + JSON.stringify(moduleUrl) + ');',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.notEqual(result.status, 0, "an unregistered bridge must prevent trusted initialization");
  assert.match(result.stderr, /occupied before trusted launcher initialization/);
});
