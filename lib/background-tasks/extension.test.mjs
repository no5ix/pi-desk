import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  BACKGROUND_TASKS_ENTRY_RELATIVE_PATH,
  BACKGROUND_TASKS_PACKAGE_NAME,
  backgroundTasksOverridePath,
  invalidateBackgroundTasksEntryCache,
  resolveBackgroundTasksEntryForCwd,
  resolveBackgroundTasksExtension,
  resolveInstalledBackgroundTasksEntry,
} = await jiti.import("./extension.ts");

test("an override checkout is loaded when present and reported missing otherwise", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bg-override-"));
  const entry = join(dir, "dist", "extensions", "background-tasks.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "export default function extension() {}");
  assert.equal(backgroundTasksOverridePath({}), undefined);
  assert.equal(backgroundTasksOverridePath({ PI_WEB_BACKGROUND_TASKS_PATH: " /tmp/bg/dist/index.js " }), "/tmp/bg/dist/index.js");
  assert.deepEqual(resolveBackgroundTasksExtension({ PI_WEB_BACKGROUND_TASKS_PATH: entry }), { entryPath: entry, reason: null });
  assert.deepEqual(resolveBackgroundTasksExtension({ PI_WEB_BACKGROUND_TASKS_PATH: "/nope/index.js" }), {
    entryPath: null, reason: "not-installed",
  });
  await rm(dir, { recursive: true, force: true });
});

const installedHere = resolveInstalledBackgroundTasksEntry() ?? resolveBackgroundTasksEntryForCwd(process.cwd());
test("the installed entrypoint is resolved from the package manifest", {
  skip: installedHere ? false : "pi-background-tasks is not installed in this checkout",
}, () => {
  assert.ok(installedHere);
  assert.ok(existsSync(installedHere));
  assert.ok(installedHere.includes(BACKGROUND_TASKS_PACKAGE_NAME));
  assert.ok(installedHere.endsWith(BACKGROUND_TASKS_ENTRY_RELATIVE_PATH));
  assert.equal(resolveInstalledBackgroundTasksEntry("there-is-no-such-pi-package"), null);
});

test("the resolver uses the Pi Desk-shipped package and caches per working directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "bg-bundled-"));
  const cwd = await mkdtemp(join(tmpdir(), "bg-cwd-"));
  const wanted = join(root, BACKGROUND_TASKS_ENTRY_RELATIVE_PATH);
  await mkdir(dirname(wanted), { recursive: true });
  await writeFile(wanted, "export default function extension() {}");
  const source = {
    resolveInstalledPackages: () => [{ root, scope: "user" }],
    resolveShippedPackage: () => wanted,
  };
  invalidateBackgroundTasksEntryCache(cwd);
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, source), wanted);
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, { resolveShippedPackage: () => null }), wanted);
  invalidateBackgroundTasksEntryCache(cwd);
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, { resolveShippedPackage: () => null }), null);
  await rm(root, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

test("a linked worktree resolves its own shipped package entrypoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "bg-bundled-worktree-"));
  const cwd = await mkdtemp(join(tmpdir(), "bg-worktree-"));
  const wanted = join(root, BACKGROUND_TASKS_ENTRY_RELATIVE_PATH);
  await mkdir(dirname(wanted), { recursive: true });
  await writeFile(wanted, "export default function extension() {}");
  invalidateBackgroundTasksEntryCache(cwd);
  const resolved = resolveBackgroundTasksExtension({}, cwd, { resolveShippedPackage: () => wanted });
  assert.deepEqual(resolved, { entryPath: wanted, reason: null });
  invalidateBackgroundTasksEntryCache(cwd);
  assert.deepEqual(resolveBackgroundTasksExtension({}, cwd, { resolveShippedPackage: () => null }), {
    entryPath: null, reason: "not-installed",
  });
  await rm(root, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});
