import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * `POST /api/files/compare-temp` — the route a temp file's comparison press calls.
 *
 * The route's whole job is to write in **one folder**, so the assertions are about the
 * refusals: an untrusted page, a non-JSON body, a name that tries to walk out of the
 * folder. The one success assertion is the fact the shell needs back — the path the
 * comparison will read.
 */

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./route.ts");
const { NextRequest } = await jiti.import("next/server");
const { tempCompareRoot } = await jiti.import("../../../../lib/temp-compare-store.ts");

const written = [];
test.after(() => {
  for (const target of written) fs.rmSync(target, { force: true });
});

async function post(body, { host = "localhost", type = "application/json" } = {}) {
  const response = await POST(new NextRequest("http://localhost/api/files/compare-temp", {
    method: "POST",
    headers: { host, "content-type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { status: response.status, payload: await response.json().catch(() => null) };
}

test("the press gets back the path the comparison reads", async () => {
  const { status, payload } = await post({ name: "untitled-4.md", content: "# notes\n" });
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.path, `${tempCompareRoot()}/untitled-4.md`);
  written.push(payload.path);
  assert.equal(fs.readFileSync(payload.path, "utf8"), "# notes\n");
});

test("a name that tries to leave the folder is refused, and nothing is written", async () => {
  const { status, payload } = await post({ name: "../../escape.md", content: "x" });
  assert.equal(status, 400);
  assert.equal(payload.code, "BAD_NAME");
  assert.equal(fs.existsSync(`${tempCompareRoot()}/escape.md`), false);
});

test("an untrusted page and a body that is not JSON are refused", async () => {
  const foreign = await post({ name: "untitled-5.md", content: "x" }, { host: "evil.example.com" });
  assert.equal(foreign.status, 403);
  const plain = await post("name=untitled-5.md", { type: "text/plain" });
  assert.equal(plain.status, 415);
  const broken = await post("{", {});
  assert.equal(broken.status, 400);
});
