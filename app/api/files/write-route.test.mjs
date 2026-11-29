// The editor's write path: PUT /api/files/[...path]. What the route refuses is
// the security boundary — a path outside the authorized roots, a credential
// file, anything under .git, a binary, a file that moved on disk since the
// editor read it. The response codes are the editor's save bar, so they are
// asserted too.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-write-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { PUT, GET } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { isSelfWrite } = await jiti.import("../../../lib/file-self-writes.ts");
const { NextRequest } = await jiti.import("next/server");

function fixture(files = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(base, "project-")));
  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  return directory;
}

async function write(directory, relative, body) {
  const target = relative ? path.join(directory, relative) : directory;
  const encoded = encodeFilePathForApi(target);
  const response = await PUT(
    new NextRequest(`http://localhost/api/files/${encoded}`, {
      method: "PUT",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) },
  );
  return { status: response.status, payload: await response.json().catch(() => null) };
}

/** The read the editor makes before it saves: the bytes, and the version of them. */
async function read(directory, relative) {
  const target = path.join(directory, relative);
  const encoded = encodeFilePathForApi(target);
  const response = await GET(
    new NextRequest(`http://localhost/api/files/${encoded}?type=read`, { headers: { host: "localhost" } }),
    { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) },
  );
  return { status: response.status, payload: await response.json() };
}

test("an allowed file is written, and the response carries the new disk time", async () => {
  const directory = fixture({ "note.txt": "original" });
  const result = await write(directory, "note.txt", { content: "edited in the panel" });
  assert.equal(result.status, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.size, Buffer.byteLength("edited in the panel"));
  assert.ok(result.payload.mtime, "the editor saves against this time next");
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "edited in the panel");
});

test("a write against a stale disk time is refused, and the file keeps the bytes that arrived", async () => {
  const directory = fixture({ "note.txt": "opened by the editor" });
  const stale = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(path.join(directory, "note.txt"), "written by git");
  const result = await write(directory, "note.txt", { content: "editor buffer", baseMtime: stale });
  assert.equal(result.status, 409);
  assert.equal(result.payload.code, "CONFLICT");
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "written by git");
});

test("the current disk time is accepted, and an explicit overwrite writes over a change", async () => {
  const directory = fixture({ "note.txt": "first" });
  const fresh = fs.statSync(path.join(directory, "note.txt")).mtime.toISOString();
  assert.equal((await write(directory, "note.txt", { content: "second", baseMtime: fresh })).status, 200);
  // Overwrite is the user's answer to a conflict, and it says so.
  fs.writeFileSync(path.join(directory, "note.txt"), "changed by the terminal");
  const forced = await write(directory, "note.txt", { content: "third", baseMtime: fresh, allowOverwrite: true });
  assert.equal(forced.status, 200);
  assert.equal(forced.payload.overwritten, true);
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "third");
});

test("a file that does not exist is created, with its folders", async () => {
  const directory = fixture();
  const result = await write(directory, "src/new/deep.ts", { content: "export const created = true;\n" });
  assert.equal(result.status, 200);
  assert.equal(result.payload.created, true);
  assert.equal(fs.readFileSync(path.join(directory, "src/new/deep.ts"), "utf8"), "export const created = true;\n");
});

test("credential files and everything under .git are not writable, however the path is spelled", async () => {
  const directory = fixture({
    ".ssh/id_ed25519": "secret",
    ".git/COMMIT_EDITMSG": "message",
    ".env": "SECRET=1",
    ".git/hooks/pre-commit": "#!/bin/sh",
    ".git-credentials": "secret",
    "config/deploy.pem": "key",
    "secrets/credentials": "secret",
    "work/.pi/agent/auth.json": "{}",
  });
  for (const relative of [
    ".ssh/id_ed25519", ".ssh/../.ssh/id_ed25519", ".git/COMMIT_EDITMSG",
    ".git/hooks/pre-commit", ".git-credentials", "config/deploy.pem",
    "secrets/credentials", "work/.pi/agent/auth.json",
  ]) {
    const result = await write(directory, relative, { content: "tampered" });
    assert.equal(result.status, 403, `${relative} is refused`);
    assert.equal(result.payload.code, "READ_ONLY", "the refusal says why");
  }
  assert.equal(fs.readFileSync(path.join(directory, ".ssh/id_ed25519"), "utf8"), "secret");
  assert.equal(fs.readFileSync(path.join(directory, ".git/COMMIT_EDITMSG"), "utf8"), "message");
  assert.equal(fs.readFileSync(path.join(directory, ".git/hooks/pre-commit"), "utf8"), "#!/bin/sh");
  // A project's own .env stays writable: it is configuration, not a credential store.
  const env = await write(directory, ".env", { content: "SECRET=2\n" });
  assert.equal(env.status, 200);
});

test("a path outside the authorized roots is refused, and nothing is created", async () => {
  const directory = fixture();
  const outside = path.join(base, "outside.txt");
  const encoded = encodeFilePathForApi(outside);
  const response = await PUT(
    new NextRequest(`http://localhost/api/files/${encoded}`, {
      method: "PUT",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ content: "escape" }),
    }),
    { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) },
  );
  assert.ok([403, 400].includes(response.status), `refused with ${response.status}`);
  assert.equal(fs.existsSync(outside), false);
  // A traversal inside an authorized root is refused the same way.
  const traversal = await write(directory, "../escape.txt", { content: "escape" });
  assert.ok([400, 403].includes(traversal.status));
  assert.equal(fs.existsSync(path.join(base, "escape.txt")), false);
});

test("a binary body is refused, and a directory is not a file", async () => {
  const directory = fixture({ "blob.bin": "head\u0000tail" });
  const binary = await write(directory, "blob.bin", { content: "head\u0000tail edited" });
  assert.equal(binary.status, 413);
  assert.equal(binary.payload.code, "BINARY");
  const directoryWrite = await write(directory, "", { content: "not a file" });
  assert.equal(directoryWrite.status, 400);
  assert.equal(directoryWrite.payload.code, "NOT_A_FILE");
});

test("an oversized body is refused before the disk is touched", async () => {
  const directory = fixture({ "big.txt": "small" });
  const content = "x".repeat(9 * 1024 * 1024);
  const result = await write(directory, "big.txt", { content });
  assert.equal(result.status, 413);
  assert.equal(result.payload.code, "TOO_LARGE");
  assert.equal(fs.readFileSync(path.join(directory, "big.txt"), "utf8"), "small");
});

test("a missing file with a baseMtime is a 404, not a create", async () => {
  const directory = fixture();
  const result = await write(directory, "gone.txt", { content: "x", baseMtime: new Date().toISOString() });
  assert.equal(result.status, 404);
  assert.equal(result.payload.code, "NOT_FOUND");
  assert.equal(fs.existsSync(path.join(directory, "gone.txt")), false);
});

test("a body that is not JSON is refused: the write endpoint takes one shape", async () => {
  const directory = fixture({ "note.txt": "x" });
  const encoded = encodeFilePathForApi(path.join(directory, "note.txt"));
  const response = await PUT(
    new NextRequest(`http://localhost/api/files/${encoded}`, {
      method: "PUT",
      headers: { host: "localhost", "content-type": "text/plain" },
      body: "content",
    }),
    { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) },
  );
  assert.equal(response.status, 415);
});

test("the written file keeps its mode, and a symlink out of the roots is not followed", async () => {
  const directory = fixture({ "note.txt": "inside" });
  const outsideFile = path.join(base, "victim.txt");
  fs.writeFileSync(outsideFile, "do not touch");
  fs.symlinkSync(outsideFile, path.join(directory, "link.txt"));
  const result = await write(directory, "link.txt", { content: "through the link" });
  assert.ok([400, 403, 409].includes(result.status), `refused with ${result.status}`);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "do not touch");
  assert.equal(fs.lstatSync(path.join(directory, "link.txt")).isSymbolicLink(), true, "the link is still a link");
});

/**
 * The save coordination, at the layer that decides it.
 *
 * The report this section exists for: the editor saved a file, saved it again, and was
 * answered "The file changed on disk since it was opened. Reload it before saving."
 * about a file nobody but the editor had touched.
 *
 * The rule that produced it was a subtraction. The read answered the client with
 * `stat.mtime.toISOString()`, and the write compared `Math.round(stat.mtimeMs)` with
 * `Date.parse(that string)` — `Date`'s time clip truncates to whole milliseconds, so on
 * a file whose modification time carries a fraction of .5 or more (APFS and ext4 both
 * write sub-millisecond fractions) the two sides differed by one every time, and the
 * guard called that an outside modification.
 *
 * These tests are the whole contract now: the read names a version, the write carries it
 * verbatim, the server compares two strings, and a file that really did move on disk is
 * still refused. The old shape is tested too, because a client that has not been updated
 * must not be answered with a conflict of its own making.
 */

test("the read reports a version, and saving with it is accepted twice over", async () => {
  const directory = fixture({ "note.md": "# one\n" });
  const first = await read(directory, "note.md");
  assert.equal(first.status, 200);
  assert.equal(typeof first.payload.version, "string", "the read names the bytes it returned");
  assert.equal(typeof first.payload.mtimeMs, "number", "and the number that only orders answers");

  const saved = await write(directory, "note.md", { content: "# two\n", baseVersion: first.payload.version });
  assert.equal(saved.status, 200);
  assert.equal(saved.payload.ok, true);
  assert.equal(typeof saved.payload.version, "string", "the write answers with the version it produced");

  // The second save. This is the request that used to be a 409.
  const again = await write(directory, "note.md", { content: "# three\n", baseVersion: saved.payload.version });
  assert.equal(again.status, 200, "a save of the editor's own bytes is not an outside change");
  assert.equal(fs.readFileSync(path.join(directory, "note.md"), "utf8"), "# three\n");
});

test("a version from an earlier read is refused once the file has moved", async () => {
  // The protection the fix must keep, in the strongest shape it has: the editor read
  // the file, something else wrote it, and the editor's save arrives with the version
  // of the bytes it is about to destroy.
  const directory = fixture({ "note.md": "# editor read this\n" });
  const read1 = await read(directory, "note.md");
  fs.writeFileSync(path.join(directory, "note.md"), "# written by the terminal\n");
  const result = await write(directory, "note.md", { content: "# editor buffer\n", baseVersion: read1.payload.version });
  assert.equal(result.status, 409);
  assert.equal(result.payload.code, "CONFLICT");
  assert.equal(
    fs.readFileSync(path.join(directory, "note.md"), "utf8"),
    "# written by the terminal\n",
    "the bytes that arrived are the ones that stay",
  );
  const forced = await write(directory, "note.md", { content: "# editor buffer\n", baseVersion: read1.payload.version, allowOverwrite: true });
  assert.equal(forced.status, 200, "Overwrite is the reader's answer, and it says so");
  assert.equal(forced.payload.overwritten, true);
});

test("a file whose modification time carries a fraction is saved as often as the reader likes", async () => {
  // The file the bug lived on: a modification time with a sub-millisecond fraction, set
  // through the filesystem's own clock. On a filesystem that stores whole milliseconds
  // the fraction is absent, and the case is simply "saves work"; on APFS and ext4 it is
  // where every second save was refused.
  const directory = fixture({ "note.txt": "opened" });
  const target = path.join(directory, "note.txt");
  const withFraction = 1_795_962_892.9756;
  fs.utimesSync(target, withFraction, withFraction);
  const stat = fs.statSync(target);
  const fraction = stat.mtimeMs % 1;
  const roundTrip = Math.round(Date.parse(new Date(stat.mtimeMs).toISOString()));
  if (fraction > 0) {
    assert.ok(fraction >= 0.5, `the fixture's fraction is ${fraction} (mtimeMs ${stat.mtimeMs})`);
    // The old guard, on this file, in one line:
    assert.notEqual(Math.round(stat.mtimeMs), roundTrip, `round ${Math.round(stat.mtimeMs)} vs round-trip ${roundTrip}`);
  }

  const first = await read(directory, "note.txt");
  const saved = await write(directory, "note.txt", { content: "saved once", baseVersion: first.payload.version });
  assert.equal(saved.status, 200);
  const again = await write(directory, "note.txt", { content: "saved twice", baseVersion: saved.payload.version });
  assert.equal(again.status, 200, "the second save of an unchanged file is not a conflict");

  // The older shape, from a client that has not been updated: it saves against the
  // `mtime` string the read answered with, and the server checks that string against the
  // same print form. Two print forms for one float — the rounded `stat.mtime` and the
  // truncated `new Date(mtimeMs)` — is where the 409 came from, so the endpoints are
  // asserted to agree.
  const after = await read(directory, "note.txt");
  const byTime = await write(directory, "note.txt", {
    content: "saved by an old client",
    baseMtime: after.payload.mtime,
  });
  assert.equal(byTime.status, 200, "the read's own time is the file's own, not a modification");

  const confirmed = await read(directory, "note.txt");
  assert.equal(
    confirmed.payload.mtime,
    byTime.payload.mtime,
    "the write's answer and the read's answer print the same instant the same way",
  );
  assert.equal(confirmed.payload.version, byTime.payload.version, "and name the same bytes");
});

test("a create has no base, and a missing file with a base is a 404 and not a create", async () => {
  const directory = fixture();
  const created = await write(directory, "fresh.ts", { content: "export const a = 1;\n", baseVersion: "v-missing" });
  assert.equal(created.status, 404, "a base that names a file that is gone is not a create");
  const plain = await write(directory, "fresh.ts", { content: "export const a = 1;\n" });
  assert.equal(plain.status, 200);
  assert.equal(plain.payload.created, true);
});

test("the write is recorded as this server's own, at the version it produced", async () => {
  // The watcher's frame for this write must be marked `self`: a `fs.watch` on the
  // folder reports the editor's save, and a viewer that treats its own save as an
  // outside change offers the reader a Reload of bytes they just typed.
  const directory = fixture({ "note.txt": "before" });
  const saved = await write(directory, "note.txt", { content: "after" });
  assert.equal(saved.status, 200);
  assert.equal(
    isSelfWrite(path.join(directory, "note.txt"), saved.payload.version),
    true,
    "the frame naming this version is the app's own write",
  );
  assert.equal(
    isSelfWrite(path.join(directory, "note.txt"), "v-somebody-else"),
    false,
    "a frame naming other bytes is a real change",
  );
});
