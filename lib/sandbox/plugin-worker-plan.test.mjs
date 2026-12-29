import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSessionPluginExtensionPaths } from "./plugin-worker-plan.ts";

function settingsManager(global = {}, project = {}) {
  return {
    getGlobalSettings: () => global,
    getProjectSettings: () => project,
    isProjectTrusted: () => true,
  };
}

test("bundled packages use ordinary SDK discovery for string and object entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-plan-"));
  try {
    const packageRoot = join(root, "packages", "fixture-plugin");
    await mkdir(join(packageRoot, "dist"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({
      dependencies: { "fixture-plugin": "file:packages/fixture-plugin" },
    }));
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "fixture-plugin",
      pi: { extensions: ["./dist/string.js", { name: "object", path: "./dist/object.js" }] },
    }));
    await writeFile(join(packageRoot, "dist", "string.js"), "export default function () {};\n");
    await writeFile(join(packageRoot, "dist", "object.js"), "export default function () {};\n");
    await mkdir(join(root, ".pi", "extensions"), { recursive: true });
    await writeFile(join(root, ".pi", "extensions", "auto.js"), "export default function () {};\n");

    const plan = await resolveSessionPluginExtensionPaths(root, root, settingsManager(), root);
    const stringPath = join(packageRoot, "dist", "string.js");
    const objectPath = join(packageRoot, "dist", "object.js");
    assert.ok(plan.sandboxedPaths.includes(stringPath));
    assert.ok(plan.sandboxedPaths.includes(objectPath));
    assert.ok(plan.sandboxedPaths.includes(join(root, ".pi", "extensions", "auto.js")));
    assert.ok(plan.unsandboxedPaths.includes(objectPath));
    assert.ok(plan.sandboxedRoots.includes(packageRoot));
    assert.ok(!plan.sandboxedPaths.some((path) => path === packageRoot));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundled entries retain ordinary enable and disable overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-plan-"));
  try {
    const packageRoot = join(root, "packages", "fixture-plugin");
    await mkdir(join(packageRoot, "dist"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({
      dependencies: { "fixture-plugin": "file:packages/fixture-plugin" },
    }));
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: "fixture-plugin",
      pi: { extensions: ["./dist/one.js", "./dist/two.js"] },
    }));
    await writeFile(join(packageRoot, "dist", "one.js"), "export default function () {};\n");
    await writeFile(join(packageRoot, "dist", "two.js"), "export default function () {};\n");
    const twoPath = join(packageRoot, "dist", "two.js");
    const disabled = await resolveSessionPluginExtensionPaths(
      root, root, settingsManager({ extensions: ["!**/two.js"] }), root,
    );
    assert.ok(!disabled.sandboxedPaths.includes(twoPath));
    assert.ok(disabled.sandboxedPaths.some((path) => path.endsWith("one.js")));

    const reenabled = await resolveSessionPluginExtensionPaths(
      root, root, settingsManager({ extensions: ["!**/two.js"] }, { extensions: ["+" + twoPath] }), root,
    );
    assert.ok(reenabled.sandboxedPaths.includes(twoPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tracked Background Tasks and Context Mode packages need no special-case loader", async () => {
  const appRoot = fileURLToPath(new URL("../../", import.meta.url));
  const plan = await resolveSessionPluginExtensionPaths(appRoot, appRoot, settingsManager(), appRoot);
  assert.ok(plan.sandboxedPaths.includes(join(appRoot, "packages", "pi-background-tasks", "dist", "extensions", "background-tasks.js")));
  assert.ok(plan.sandboxedPaths.includes(join(appRoot, "packages", "pi-context-mode", "dist", "extensions", "context-mode.js")));
  assert.ok(plan.unsandboxedPaths.includes(join(appRoot, "packages", "pi-background-tasks", "dist", "extensions", "background-tasks.js")));
});


test("default app root uses the server working directory", async () => {
  const appRoot = process.cwd();
  const plan = await resolveSessionPluginExtensionPaths(appRoot, appRoot, settingsManager());
  assert.ok(plan.sandboxedPaths.includes(join(appRoot, "packages", "pi-background-tasks", "dist", "extensions", "background-tasks.js")));
  assert.ok(plan.sandboxedPaths.includes(join(appRoot, "packages", "pi-context-mode", "dist", "extensions", "context-mode.js")));
});


test("discovery loads one enabled copy of an upstream extension across package aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-plan-identity-"));
  try {
    const repository = "git+https://github.com/mksglu/context-mode.git";
    const makePackage = async (name, relativePath, manifestEntry, repo = repository) => {
      const packageRoot = join(root, name);
      const extensionPath = join(packageRoot, relativePath);
      await mkdir(join(extensionPath, ".."), { recursive: true });
      await writeFile(extensionPath, "export default function () {};\n");
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({
        name,
        repository: repo,
        pi: { extensions: [manifestEntry] },
      }));
      return extensionPath;
    };

    const vendoredPath = await makePackage(
      "pi-context-mode",
      "dist/extensions/context-mode.js",
      { name: "context-mode", path: "./dist/extensions/context-mode.js" },
    );
    const installedPath = await makePackage(
      "context-mode",
      "pi/index.js",
      "./pi/index.js",
    );
    const unrelatedPath = await makePackage(
      "another-context-plugin",
      "pi/index.js",
      "./pi/index.js",
      "https://github.com/example/another-context-plugin",
    );

    const plan = await resolveSessionPluginExtensionPaths(
      root,
      root,
      settingsManager({ extensions: [vendoredPath, installedPath, unrelatedPath] }),
      root,
    );
    assert.ok(plan.sandboxedPaths.includes(vendoredPath));
    assert.ok(!plan.sandboxedPaths.includes(installedPath),
      "the second installation of the same upstream extension is not loaded twice");
    assert.ok(plan.sandboxedPaths.includes(unrelatedPath),
      "an unrelated extension remains enabled");
    assert.deepEqual(plan.unsandboxedPaths, plan.sandboxedPaths);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
