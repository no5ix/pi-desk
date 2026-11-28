import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "jiti";

// A path the desktop shell's **native open panel** handed the app, turned into
// something the file routes will read. The panel chose the file with the user's
// own hand — which is exactly why its answer is not an authorization: this route
// is the step that grants it, to nobody but the desktop shell (per-process token,
// loopback host, no relay mark), and only for the folder that contains what was
// picked. A folder macOS TCC refuses is answered with the sentence that says
// what to do about it, because "Access denied" beside a dialog the user just
// used is a dead end.

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, interopDefault: true, moduleCache: false });
const { POST } = await jiti.import("./route.ts");
const { isFilePathAllowed, normalizeSlashes } = await jiti.import("../../../../lib/file-access.ts");
const { getAdditionalAllowedRoots } = await jiti.import("../../../../lib/allowed-roots.ts");

const TOKEN = "a".repeat(64);
// The route reads the per-process token from the environment the desktop shell
// starts the server with; the tests wear the same coat.
const savedTokenEnv = process.env.PI_DESKTOP_API_TOKEN;
process.env.PI_DESKTOP_API_TOKEN = TOKEN;
test.after(() => {
  if (savedTokenEnv === undefined) delete process.env.PI_DESKTOP_API_TOKEN;
  else process.env.PI_DESKTOP_API_TOKEN = savedTokenEnv;
});
const SLASH = (value) => normalizeSlashes(value);

function post(body, { token = TOKEN, host = "localhost:30141", origin = "http://localhost:30141", relayMark = false } = {}) {
  const headers = {
    host,
    origin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  if (token) headers["x-pi-desktop-token"] = token;
  if (relayMark) headers["x-pi-relay"] = "1";
  return POST(new Request("http://localhost:30141/api/desktop/open-path", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }));
}

async function tempRoot(name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `open-path-${name}-`));
  getAdditionalAllowedRoots().delete(SLASH(dir));
  return dir;
}

test("a request without the per-process desktop token is refused, and grants nothing", async () => {
  const dir = await tempRoot("token");
  const previous = new Set(getAdditionalAllowedRoots());
  try {
    const file = path.join(dir, "a.txt");
    await fs.writeFile(file, "contents\n");

    const res = await post({ path: file }, { token: null });
    assert.equal(res.status, 403, "the native dialog lives in the desktop shell; nothing else may ask");
    assert.equal(getAdditionalAllowedRoots().has(SLASH(dir)), false, "the panel's path is not an authorization");

    const wrong = await post({ path: file }, { token: "b".repeat(64) });
    assert.equal(wrong.status, 403, "a guessed token is the same answer");
    assert.deepEqual([...getAdditionalAllowedRoots()], [...previous], "nothing was granted on the way");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the token does not carry a request that came from another machine", async () => {
  const dir = await tempRoot("lan");
  try {
    const file = path.join(dir, "a.txt");
    await fs.writeFile(file, "contents\n");
    const lan = await post({ path: file }, {
      host: "192.168.32.7:30141",
      origin: "http://192.168.32.7:30141",
    });
    assert.equal(lan.status, 403, "a LAN client is not the desktop shell, token or not");
    assert.equal(getAdditionalAllowedRoots().has(SLASH(dir)), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a relative path is refused: the native panel answers with absolute paths, so this is not the panel", async () => {
  const dir = await tempRoot("relative");
  const previous = new Set(getAdditionalAllowedRoots());
  try {
    for (const candidate of ["a.txt", "./a.txt", "..", "~/notes.md", "", "  ", "has\0nul"]) {
      const res = await post({ path: candidate });
      assert.equal(res.status, 400, `${JSON.stringify(candidate)} is refused`);
    }
    const noPath = await post({});
    assert.equal(noPath.status, 400, "a body without a path is the same answer");
    assert.deepEqual([...getAdditionalAllowedRoots()], [...previous], "nothing was granted");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a picked file grants its own folder, and the answer is the resolved path", async () => {
  const dir = await tempRoot("file");
  try {
    const nested = path.join(dir, "nested");
    await fs.mkdir(nested);
    const file = path.join(nested, "notes.md");
    await fs.writeFile(file, "# notes\n");
    assert.equal(isFilePathAllowed(file, getAdditionalAllowedRoots()), false, "not readable before the pick");

    const res = await post({ path: path.join(dir, ".", "nested", "notes.md") });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "file");
    assert.equal(body.path, SLASH(file), "the resolved path comes back, not the caller's spelling");
    assert.equal(getAdditionalAllowedRoots().has(SLASH(nested)), true, "the folder that contains the file is readable now — a tab reads its siblings' links");
    assert.equal(isFilePathAllowed(file, getAdditionalAllowedRoots()), true, "and the file route will take it");
    assert.equal(isFilePathAllowed(path.join(dir, "sibling.txt"), getAdditionalAllowedRoots()), false, "the grant is the folder, not the whole disk above it");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a picked folder grants itself, for the file list to show", async () => {
  const dir = await tempRoot("dir");
  const picked = path.join(dir, "work");
  try {
    await fs.mkdir(picked);
    const res = await post({ path: picked });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.kind, "directory");
    assert.equal(body.path, SLASH(picked));
    assert.equal(getAdditionalAllowedRoots().has(SLASH(picked)), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a path the panel named and the disk cannot read is answered with a reason, not accepted", async () => {
  const dir = await tempRoot("missing");
  try {
    const res = await post({ path: path.join(dir, "gone.txt") });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /does not exist/);

    const escape = await post({ path: path.join(dir, "..", "..", "definitely", "not", "here") });
    assert.equal(escape.status, 400, "`..` is resolved, so the answer is about the real path");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a folder the app may not read (macOS privacy) answers in words that say what to do", async () => {
  const dir = await tempRoot("locked");
  const locked = path.join(dir, "locked");
  try {
    await fs.mkdir(locked);
    await fs.writeFile(path.join(locked, "secret.txt"), "x\n");
    await fs.chmod(locked, 0o000);

    const res = await post({ path: locked });
    const body = await res.json();
    // Root and some CI runners sit outside the mode bits, so the assertion
    // follows what this host actually reports — the shape is what is pinned.
    if (res.status === 200) {
      assert.equal(body.kind, "directory", "readable here: granted");
    } else {
      assert.equal(res.status, 403, "a refusal, not a 500 and not a silent grant");
      assert.match(body.error, /privacy|permission|denied|cannot be read/i, "the sentence names the OS rule, the way /api/cwd/validate does");
      assert.equal(getAdditionalAllowedRoots().has(SLASH(locked)), false, "nothing is granted on a folder the server cannot read");
    }
  } finally {
    await fs.chmod(locked, 0o755).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a device path is not a document", async () => {
  const dir = await tempRoot("device");
  try {
    const fifo = path.join(dir, "pipe");
    const res = await post({ path: os.platform() === "win32" ? "\\\\.\\NUL" : "/dev/stdin" });
    // /dev/stdin is a character device: neither a file nor a folder, so there is
    // nothing to read as a document and nothing to grant.
    if (os.platform() !== "win32") {
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /files and folders/i);
    }
    void fifo;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
