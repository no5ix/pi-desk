import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Loaded through jiti so the module's own extensionless imports resolve the way
// the app resolves them (tsconfig moduleResolution: "bundler").
async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./allowed-roots.ts");
}

/** The module keeps its state on globalThis, so clearing it is a server restart. */
function restartServer() {
  const pending = globalThis.__piAllowedRootsFlush;
  if (pending) clearTimeout(pending);
  globalThis.__piAllowedRootsFlush = undefined;
  globalThis.__piAllowedRootsCache = undefined;
  globalThis.__piAdditionalAllowedRoots = undefined;
  globalThis.__piAdditionalAllowedRootsLoaded = undefined;
  globalThis.__piAllowedRootsOnDisk = undefined;
  globalThis.__piAllowedRootsRunOnly = undefined;
}

function withAgentDir(t, agentDir) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

// A folder the app granted, outside the machine's temp root: the persistence
// rule deliberately skips temp paths (the app's own fixtures live there), so a
// test of durability has to name a folder it does not treat as disposable.
function durableFolder(name) {
  return path.join(process.cwd(), "pi-web-allowed-roots-fixture", name);
}

test("a granted folder survives a server restart", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { allowFileRoot, flushAllowedRoots, getAllowedRootsFile, getAdditionalAllowedRoots } = await loadSubject();
  restartServer();

  const folder = durableFolder("notes");
  allowFileRoot(folder);
  flushAllowedRoots();

  const file = getAllowedRootsFile(agentDir);
  assert.ok(fs.existsSync(file), "the grants were written to Pi Web's own state file");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.version, 1);
  assert.ok(stored.roots.includes(folder.replace(/\\/g, "/")), JSON.stringify(stored));

  // The reboot: nothing in memory, the file is what the set starts from.
  restartServer();
  assert.ok(getAdditionalAllowedRoots().has(folder.replace(/\\/g, "/")), "the tab's folder is readable again after the restart");
});

test("the grants file is private to the user", { skip: process.platform === "win32" }, async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { allowFileRoot, flushAllowedRoots, getAllowedRootsFile } = await loadSubject();
  restartServer();

  allowFileRoot(durableFolder("private"));
  flushAllowedRoots();

  assert.equal(fs.statSync(getAllowedRootsFile(agentDir)).mode & 0o777, 0o600);
});

test("the durable list is capped and keeps the folders in use", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { allowFileRoot, flushAllowedRoots, getAllowedRootsFile, MAX_PERSISTED_ALLOWED_ROOTS } = await loadSubject();
  restartServer();

  const oldest = durableFolder("oldest");
  allowFileRoot(oldest);
  for (let i = 0; i < MAX_PERSISTED_ALLOWED_ROOTS + 25; i += 1) allowFileRoot(durableFolder(`bulk-${i}`));
  // Re-opening an old folder moves it to the newest end, so the cap drops what
  // nothing asked for lately rather than what was opened first.
  allowFileRoot(oldest);
  flushAllowedRoots();

  const stored = JSON.parse(fs.readFileSync(getAllowedRootsFile(agentDir), "utf8"));
  assert.equal(stored.roots.length, MAX_PERSISTED_ALLOWED_ROOTS);
  assert.ok(stored.roots.includes(oldest.replace(/\\/g, "/")), "a re-used folder is not evicted");
  assert.ok(!stored.roots.includes(durableFolder("bulk-0").replace(/\\/g, "/")), "the oldest fall off");
});

test("a grant under the machine's temp root is not persisted", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  const tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-fixture-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync(tempFolder, { recursive: true, force: true });
  });
  const { allowFileRoot, flushAllowedRoots, getAllowedRootsFile, getAdditionalAllowedRoots } = await loadSubject();
  restartServer();

  allowFileRoot(tempFolder);
  flushAllowedRoots();

  assert.ok(getAdditionalAllowedRoots().has(tempFolder.replace(/\\/g, "/")), "the grant works for this run");
  assert.ok(!fs.existsSync(getAllowedRootsFile(agentDir)), "and no disposable folder is written down");
});

test("a directory link's approval is a run's choice and is never written down", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { allowFileRootForRun, flushAllowedRoots, getAllowedRootsFile, getAdditionalAllowedRoots } = await loadSubject();
  restartServer();

  const linkTarget = durableFolder("linked-outside");
  allowFileRootForRun(linkTarget);
  flushAllowedRoots();

  assert.ok(getAdditionalAllowedRoots().has(linkTarget.replace(/\\/g, "/")), "the target is browsable this run");
  assert.ok(!fs.existsSync(getAllowedRootsFile(agentDir)), "and the widening ends with the process");

  restartServer();
  assert.ok(!getAdditionalAllowedRoots().has(linkTarget.replace(/\\/g, "/")), "the restart takes it back");
});

test("an unwritable state directory keeps the grant and never throws", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  const blocker = path.join(base, "not-a-directory");
  fs.writeFileSync(blocker, "bytes");
  withAgentDir(t, path.join(blocker, "agent"));
  t.after(() => {
    restartServer();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const { allowFileRoot, persistAllowedRoots, getAdditionalAllowedRoots } = await loadSubject();
  restartServer();

  const folder = durableFolder("unwritable");
  allowFileRoot(folder);

  assert.equal(persistAllowedRoots(), false, "the write reports that it did not land");
  assert.ok(getAdditionalAllowedRoots().has(folder.replace(/\\/g, "/")), "the grant stays in memory");
});

test("a broken grants file is no grants, and the legacy array shape is read", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { getAllowedRootsFile, getAdditionalAllowedRoots, readPersistedAllowedRoots } = await loadSubject();

  const file = getAllowedRootsFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  fs.writeFileSync(file, "{ half-");
  restartServer();
  assert.deepEqual(readPersistedAllowedRoots(file), [], "an unparseable file reads as no grants");
  assert.ok(getAdditionalAllowedRoots() instanceof Set, "and the set is built anyway");

  fs.writeFileSync(file, JSON.stringify(["/legacy/folder"]));
  restartServer();
  assert.deepEqual(readPersistedAllowedRoots(file), ["/legacy/folder"], "a bare array is the old shape of the same list");
});

test("a persisted grant reaches the file routes' allow-list after a restart", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-allowed-roots-"));
  withAgentDir(t, agentDir);
  t.after(() => {
    restartServer();
    globalThis.__piSessionListCache = undefined;
    globalThis.__piSessionListGeneration = undefined;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url);
  const { allowFileRoot, flushAllowedRoots } = await jiti.import("./allowed-roots.ts");
  restartServer();

  const folder = durableFolder("read-path");
  allowFileRoot(folder);
  flushAllowedRoots();

  // The restart, then the read that the restored tab makes.
  restartServer();
  const { getAllowedFileRoots, isFilePathAllowed } = await jiti.import("./file-access.ts");
  const roots = await getAllowedFileRoots();
  assert.ok(isFilePathAllowed(path.join(folder, "prompts.md"), roots), "the tab's read is no longer refused");
});
