// What npm 11 actually hands a lifecycle script for each way of spelling a port, measured
// against a real npm rather than assumed. `bin/worktree-port.js` reads exactly these shapes,
// and the shapes are npm's, not ours: npm keeps `--port` as its own config, forwards the
// number as a bare positional argument, and answers a bare `-port` with `npm_config_port=true`.
//
// The spellings the user types are the ones this file pins:
//   npm run dev -p 30166      npm run dev -port 30166
//   npm run dev --port 30143  npm run dev --port=30166
//   npm run dev -p=30166      npm run dev -- -p 30166
//   npm run dev 30166
// The glued `-p30166` is the one spelling that cannot work: npm consumes the whole token and
// forwards nothing, so the launcher never learns a port was asked for.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { readPortArgument, stripPortArguments } = require("../bin/worktree-port.js");

const PROBE = `
const configs = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.toLowerCase().startsWith("npm_config_")) configs[key.toLowerCase()] = value;
}
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), configs }) + "\\n");
`;

async function makeProbePackage() {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-port-spelling-"));
  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "port-spellings",
    version: "1.0.0",
    scripts: { dev: "node probe.mjs", start: "node probe.mjs" },
  }));
  await writeFile(path.join(dir, "probe.mjs"), PROBE);
  return dir;
}

function npmProbe(dir, script, spelling) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["run", script, ...(spelling.length ? spelling : [])];
  const env = { ...process.env };
  // The probe measures what npm derives from the command line, so nothing inherited may
  // answer for it.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith("npm_config_")) delete env[key];
  }
  delete env.PI_WEB_PORT;
  delete env.PORT;
  const result = spawnSync(npm, args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env,
    shell: process.platform === "win32",
  });
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  const line = result.stdout.split("\n").filter((l) => l.startsWith("{")).at(-1);
  return JSON.parse(line);
}

test("every port spelling npm forwards reaches readPortArgument", async (t) => {
  const dir = await makeProbePackage();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cases = [
    { spelling: ["-p", "30166"], expected: "30166" },
    { spelling: ["-port", "30166"], expected: "30166" },
    { spelling: ["--port", "30143"], expected: "30143" },
    { spelling: ["--port=30166"], expected: "30166" },
    { spelling: ["-p=30166"], expected: "30166" },
    { spelling: ["--", "-p", "30166"], expected: "30166" },
    { spelling: ["30166"], expected: "30166" },
  ];

  for (const script of ["dev", "start"]) {
    for (const { spelling, expected } of cases) {
      const probe = npmProbe(dir, script, spelling);
      // npm's own config noise is never a port: `-port`/`--port` leave `npm_config_port=true`.
      const port = readPortArgument(probe.argv, probe.configs);
      assert.equal(port, expected, `npm run ${script} ${spelling.join(" ")} -> argv ${JSON.stringify(probe.argv)}`);
      assert.deepEqual(stripPortArguments(probe.argv).filter((arg) => /^\d+$/.test(arg)), [],
        `npm run ${script} ${spelling.join(" ")} leaves a bare number for Next to read as a directory`);
    }
  }
});

test("npm swallows the glued -p30166, so the launcher cannot see it", async (t) => {
  const dir = await makeProbePackage();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const probe = npmProbe(dir, "dev", ["-p30166"]);
  assert.deepEqual(probe.argv, []);
  assert.equal(readPortArgument(probe.argv, probe.configs), undefined);
  assert.equal(probe.configs.npm_config_port, undefined, "npm forwards neither the flag nor its value");
});

test("a bare --port with no value is not read as a port", async (t) => {
  const dir = await makeProbePackage();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const probe = npmProbe(dir, "dev", ["--port"]);
  // npm leaves npm_config_port=true for a flag with no value; true is a boolean, not 30141.
  assert.equal(readPortArgument(probe.argv, probe.configs), undefined,
    `argv ${JSON.stringify(probe.argv)} configs ${JSON.stringify(probe.configs)}`);
});
