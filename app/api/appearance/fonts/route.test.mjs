import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalDir = process.env.PI_CODING_AGENT_DIR;
const originalConfigPath = process.env.PI_DESK_CONFIG_PATH;
const dir = await mkdtemp(join(tmpdir(), "pi-fonts-test-"));
process.env.PI_CODING_AGENT_DIR = dir;
const file = join(dir, "pi-desk-conf.json");
process.env.PI_DESK_CONFIG_PATH = file;
const { GET, PUT } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./route.ts");
after(async () => {
  if (originalConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
  else process.env.PI_DESK_CONFIG_PATH = originalConfigPath;
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  await rm(dir, { recursive: true, force: true });
});
const request = (body, headers = {}) => new Request("http://localhost/api/appearance/fonts", {
  method: "PUT", headers: { Host: "localhost", "Content-Type": "application/json", ...headers }, body,
});

test("font saves and resets preserve backgrounds and other Pi-desk preferences", async () => {
  assert.deepEqual(await (await GET()).json(), { fonts: null });
  await writeFile(file, JSON.stringify({ version: 1, background: "mist", artifacts: { promptEnabled: false }, other: { keep: true } }));
  for (const fonts of [{ ui: "Microsoft YaHei", mono: "Consolas" }, { ui: "思源黑体 CN", mono: "JetBrains Mono" }, { ui: "", mono: "" }]) {
    assert.equal((await PUT(request(JSON.stringify({ fonts })))).status, 200);
    assert.deepEqual(await (await GET()).json(), { fonts });
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.equal(stored.background, "mist");
    assert.deepEqual(stored.artifacts, { promptEnabled: false });
    assert.deepEqual(stored.other, { keep: true });
    assert.deepEqual(stored.appearance.fonts, fonts);
  }
});

test("untrusted, malformed and CSS-like font values never change the settings file", async () => {
  const before = await readFile(file, "utf8");
  for (const [body, headers, status] of [
    ['{"fonts":{"ui":"Arial","mono":""}}', { Origin: "https://untrusted.example" }, 403],
    ['{"fonts":{"ui":"Arial","mono":""}}', { "Content-Type": "text/plain" }, 415],
    ["{", {}, 400], ["null", {}, 400], ['{"fonts":{}}', {}, 400],
    ['{"fonts":{"ui":"Arial; color:red","mono":""}}', {}, 400],
    ['{"fonts":{"ui":"Arial","mono":12}}', {}, 400],
  ]) {
    assert.equal((await PUT(request(body, headers))).status, status);
    assert.equal(await readFile(file, "utf8"), before);
  }
});

test("an unreadable configuration is reported and cannot be overwritten", async () => {
  await writeFile(file, "{damaged");
  assert.equal((await GET()).status, 500);
  assert.equal((await PUT(request('{"fonts":{"ui":"Arial","mono":""}}'))).status, 500);
  assert.equal(await readFile(file, "utf8"), "{damaged");
});
