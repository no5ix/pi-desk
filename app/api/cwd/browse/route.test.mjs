import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
const { NextRequest } = await jiti.import("next/server");

function browseRequest(directory) {
  const url = directory ? `http://localhost/api/cwd/browse?path=${encodeURIComponent(directory)}` : "http://localhost/api/cwd/browse";
  return new NextRequest(url);
}

test("returns a permission error for a read-denied directory instead of a raw fs error", async (t) => {
  if (process.platform === "win32") return t.skip("chmod does not restrict reads on Windows");
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-browse-"));
  const denied = path.join(root, "denied");
  await mkdir(denied);
  await chmod(denied, 0o000);
  try {
    const response = await GET(browseRequest(denied));
    assert.equal(response.status, 403);
    const data = await response.json();
    assert.ok(data.error.includes(denied), `message should name the denied path, got: ${data.error}`);
    assert.match(data.error, /隐私与安全性/);
    assert.doesNotMatch(data.error, /EACCES|EPERM/);
  } finally {
    await chmod(denied, 0o755);
    await rm(root, { recursive: true, force: true });
  }
});

test("lists readable directories with the resolved path and parent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-browse-"));
  await mkdir(path.join(root, "project"));
  try {
    const response = await GET(browseRequest(root));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.parentPath, path.dirname(await realpath(root)));
    assert.equal(data.path, await realpath(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports missing directories as before", async () => {
  const missing = path.join(tmpdir(), `pi-web-missing-${Date.now()}`);
  const response = await GET(browseRequest(missing));
  assert.equal(response.status, 404);
  const data = await response.json();
  assert.match(data.error, /Directory does not exist/);
});

test("lists the directory's files only when asked (?files=1)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-browse-"));
  await mkdir(path.join(root, "project"));
  await writeFile(path.join(root, "notes.txt"), "test", "utf8");
  try {
    const plain = await GET(new NextRequest(`http://localhost/api/cwd/browse?path=${encodeURIComponent(root)}`));
    const plainData = await plain.json();
    assert.equal(plainData.files, undefined, "the folder window's answer carries no file list");

    const withFiles = await GET(new NextRequest(`http://localhost/api/cwd/browse?path=${encodeURIComponent(root)}&files=1`));
    assert.equal(withFiles.status, 200);
    const data = await withFiles.json();
    assert.deepEqual(data.files.map((entry) => entry.name), ["notes.txt"], "the file window's answer lists the files");
    assert.equal(data.files[0].path, path.join(await realpath(root), "notes.txt"));
    assert.equal(data.files[0].size, 4);
    assert.ok(Array.isArray(data.directories), "and still lists the folders");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
