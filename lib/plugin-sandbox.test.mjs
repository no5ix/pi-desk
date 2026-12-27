import assert from "node:assert/strict";
import test from "node:test";
import {
  applySandboxedUpdate, buildPluginExecutionPlan, filterSettingsForPartition, isPluginSandboxed,
  isValidPluginIdentity, parsePluginIdentity, pluginIdentityForFile, pluginIdentityForPackage, readSandboxedMap,
} from "./plugin-sandbox.mjs";

test("identities distinguish scope and kind", () => {
  assert.equal(pluginIdentityForPackage("npm:context-mode", "global"), "pkg:global:npm:context-mode");
  assert.equal(pluginIdentityForPackage("npm:context-mode", "project"), "pkg:project:npm:context-mode");
  assert.equal(pluginIdentityForFile("global", "extensions/rtk.ts"), "file:global:extensions/rtk.ts");
  assert.equal(parsePluginIdentity("pkg:global:https://github.com/x/y").remainder, "https://github.com/x/y");
  assert.equal(isValidPluginIdentity("file:global:../evil.ts"), false);
  assert.equal(isValidPluginIdentity("pkg:global:"), false);
  assert.equal(isValidPluginIdentity("random"), false);
  assert.equal(isValidPluginIdentity("file:global:extensions/no-extension"), false);
});

test("missing settings default to Sandboxed ON; only explicit false opts out", () => {
  assert.equal(isPluginSandboxed({ version: 1 }, "pkg:global:npm:x"), true);
  assert.equal(isPluginSandboxed({ version: 1, plugins: { sandboxed: { "pkg:global:npm:x": false } } }, "pkg:global:npm:x"), false);
  assert.equal(isPluginSandboxed({ version: 1, plugins: { sandboxed: { "pkg:global:npm:x": "no" } } }, "pkg:global:npm:x"), true);
  assert.deepEqual([...readSandboxedMap({ version: 1, plugins: { sandboxed: { "pkg:global:npm:x": false, bad: true } } })], [["pkg:global:npm:x", false]]);
});

test("applySandboxedUpdate preserves unrelated config and validates", () => {
  const config = { version: 1, mcp: { global: { keep: true } }, plugins: { sandboxed: { "pkg:global:npm:a": true } } };
  applySandboxedUpdate(config, "pkg:global:npm:b", false);
  assert.deepEqual(config.plugins.sandboxed, { "pkg:global:npm:a": true, "pkg:global:npm:b": false });
  assert.deepEqual(config.mcp, { global: { keep: true } });
  assert.throws(() => applySandboxedUpdate(config, "nope", true), /invalid plugin identity/);
  assert.throws(() => applySandboxedUpdate(config, "pkg:global:npm:c", "yes"), /boolean/);
});

test("execution plan partitions enabled plugins and excludes disabled", () => {
  const plan = buildPluginExecutionPlan({
    packages: {
      global: ["npm:sandboxed-one", "npm:runtime-one", { source: "npm:off", extensions: [], skills: [], prompts: [], themes: [] }],
      project: ["npm:project-one"],
    },
    extensions: { global: [], project: [] },
    agentDir: "/agent", cwd: "/work", autoDiscovered: [],
    sandboxedMap: new Map([["pkg:global:npm:runtime-one", false]]),
  });
  assert.deepEqual(plan.sandboxed.map((e) => e.identity), ["pkg:global:npm:sandboxed-one", "pkg:project:npm:project-one"]);
  assert.deepEqual(plan.runtime.map((e) => e.identity), ["pkg:global:npm:runtime-one"]);
  assert.deepEqual(plan.disabled.map((e) => e.identity), ["pkg:global:npm:off"]);
});

test("runtime filter drops sandboxed packages and force-excludes sandboxed auto-discovered files", () => {
  const settings = { packages: ["npm:a", "npm:b"], extensions: ["./extensions/keep.ts"], other: 1 };
  const filtered = filterSettingsForPartition(settings, {
    mode: "runtime", scope: "global", baseDir: "/agent",
    sandboxedIds: new Set(["pkg:global:npm:a", "file:global:extensions/auto.ts"]),
    autoDiscovered: [{ identity: "file:global:extensions/auto.ts", scope: "global", relativePath: "extensions/auto.ts" }],
  });
  assert.deepEqual(filtered.packages, ["npm:b"]);
  assert.deepEqual(filtered.extensions, ["./extensions/keep.ts", "-extensions/auto.ts"]);
  assert.equal(filtered.other, 1);
});

test("worker filter keeps only sandboxed plugins", () => {
  const settings = { packages: ["npm:a", "npm:b"] };
  const filtered = filterSettingsForPartition(settings, {
    mode: "worker", scope: "global", baseDir: "/agent", sandboxedIds: new Set(["pkg:global:npm:a"]), autoDiscovered: [],
  });
  assert.deepEqual(filtered.packages, ["npm:a"]);
});
