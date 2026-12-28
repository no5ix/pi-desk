import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-plugin-route-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousConfigPath = process.env.PI_DESK_CONFIG_PATH;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_DESK_CONFIG_PATH = join(root, "pi-desk-conf.json");
await mkdir(join(agentDir, "extensions"), { recursive: true });
await mkdir(cwd);
await writeFile(join(agentDir, "extensions", "rtk.ts"), "export default () => {};\n");

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { GET, POST } = await jiti.import("./route.ts");
const { PLUGIN_SANDBOX_SETTINGS_ENABLED } = await jiti.import("../../../lib/plugin-sandbox-settings.ts");
allowFileRoot(cwd);

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
  else process.env.PI_DESK_CONFIG_PATH = previousConfigPath;
  await rm(root, { recursive: true, force: true });
});

test("lists auto-discovered top-level extensions", async () => {
  const response = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.packages, []);
  assert.deepEqual(body.standaloneExtensions, [{
    kind: "extension",
    name: "rtk",
    path: join(agentDir, "extensions", "rtk.ts"),
    relativePath: "extensions/rtk.ts",
    scope: "global",
    enabled: true,
    sandboxed: PLUGIN_SANDBOX_SETTINGS_ENABLED,
  }]);
  assert.equal(body.totals.extensions, 1);
});

test("reports the package description from package.json", async () => {
  const packageDir = join(root, "pkg-with-description");
  await mkdir(join(packageDir, "extensions"), { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({
    name: "pkg-with-description",
    version: "1.2.3",
    description: "Adds descriptions to the Plugins panel.",
  }));
  await writeFile(join(packageDir, "extensions", "index.ts"), "export default () => {};\n");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));

  const response = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  const body = await response.json();

  assert.equal(response.status, 200);
  const installed = body.packages.find((pkg) => pkg.source === packageDir);
  assert.ok(installed, "configured package is listed");
  assert.equal(installed.description, "Adds descriptions to the Plugins panel.");
});

async function makePackage(name) {
  const packageDir = join(root, name);
  await mkdir(join(packageDir, "extensions"), { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  await writeFile(join(packageDir, "extensions", "index.ts"), "export default () => {};\n");
  return packageDir;
}

const off = { extensions: [], skills: [], prompts: [], themes: [] };
const settingsPath = join(agentDir, "settings.json");

async function readPackages() {
  return JSON.parse(await readFile(settingsPath, "utf8")).packages;
}

function postPlugins(body, projectCwd = cwd) {
  return POST(new Request("http://localhost/api/plugins", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ cwd: projectCwd, ...body }),
  }));
}

test("plugin sandbox API and reported state stay disabled behind the feature gate", { skip: PLUGIN_SANDBOX_SETTINGS_ENABLED }, async () => {
  const packageDir = await makePackage("sandbox-gated-package");
  await writeFile(settingsPath, JSON.stringify({ packages: [packageDir] }));
  const path = join(agentDir, "extensions", "rtk.ts");
  const packageKey = JSON.stringify(["package", "global", packageDir]);
  const extensionKey = JSON.stringify(["extension", "global", path]);
  const originalConfig = {
    version: 1,
    plugins: { sandboxed: { [packageKey]: true, [extensionKey]: true } },
  };
  await writeFile(process.env.PI_DESK_CONFIG_PATH, JSON.stringify(originalConfig));

  const listed = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  const listedBody = await listed.json();
  assert.equal(listed.status, 200);
  assert.equal(listedBody.packages.find((pkg) => pkg.source === packageDir).sandboxed, false);
  assert.equal(listedBody.standaloneExtensions.find((extension) => extension.path === path).sandboxed, false);

  const disableAll = await postPlugins({ action: "sandbox-all-off" });
  assert.equal(disableAll.status, 404);
  const standaloneToggle = await postPlugins({ action: "sandbox", path, scope: "global", sandboxed: true });
  assert.equal(standaloneToggle.status, 404);
  const packageToggle = await postPlugins({ action: "sandbox", source: packageDir, scope: "global", sandboxed: false });
  assert.equal(packageToggle.status, 404);

  assert.deepEqual(
    JSON.parse(await readFile(process.env.PI_DESK_CONFIG_PATH, "utf8")),
    originalConfig,
    "disabled API actions must not mutate saved preferences",
  );
});

test("legacy sandbox-all-off action remains available when the feature gate is enabled", { skip: !PLUGIN_SANDBOX_SETTINGS_ENABLED }, async () => {
  const packageDir = await makePackage("sandbox-all-off-package");
  await writeFile(settingsPath, JSON.stringify({ packages: [packageDir] }));
  const path = join(agentDir, "extensions", "rtk.ts");

  const response = await postPlugins({ action: "sandbox-all-off" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.packages.find((pkg) => pkg.source === packageDir).sandboxed, false);
  assert.equal(body.standaloneExtensions.find((extension) => extension.path === path).sandboxed, false);
});

test("legacy standalone sandbox preferences remain editable when the feature gate is enabled", { skip: !PLUGIN_SANDBOX_SETTINGS_ENABLED }, async () => {
  const path = join(agentDir, "extensions", "rtk.ts");
  await writeFile(process.env.PI_DESK_CONFIG_PATH, JSON.stringify({ version: 1 }));
  const before = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  assert.equal((await before.json()).standaloneExtensions[0].sandboxed, true);

  const changed = await postPlugins({ action: "sandbox", path, scope: "global", sandboxed: false });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).standaloneExtensions[0].sandboxed, false);

  const restored = await postPlugins({ action: "sandbox", path, scope: "global", sandboxed: true });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).standaloneExtensions[0].sandboxed, true);
});

test("legacy package sandbox preferences remain editable when the feature gate is enabled", { skip: !PLUGIN_SANDBOX_SETTINGS_ENABLED }, async () => {
  const packageDir = await makePackage("sandbox-toggle-package");
  await writeFile(settingsPath, JSON.stringify({ packages: [packageDir] }));
  await writeFile(process.env.PI_DESK_CONFIG_PATH, JSON.stringify({ version: 1 }));

  const before = await GET(new Request(`http://localhost/api/plugins?cwd=${encodeURIComponent(cwd)}`));
  assert.equal((await before.json()).packages.find((pkg) => pkg.source === packageDir).sandboxed, true);

  const changed = await postPlugins({ action: "sandbox", source: packageDir, scope: "global", sandboxed: false });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).packages.find((pkg) => pkg.source === packageDir).sandboxed, false);

  const enabled = await postPlugins({ action: "sandbox", source: packageDir, scope: "global", sandboxed: true });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).packages.find((pkg) => pkg.source === packageDir).sandboxed, true);

  const config = JSON.parse(await readFile(process.env.PI_DESK_CONFIG_PATH, "utf8"));
  const key = JSON.stringify(["package", "global", packageDir]);
  assert.equal(config.plugins.sandboxed[key], true);
});

test("bulk disable writes every listed package and reports each one", async () => {
  const [alpha, beta, gamma] = await Promise.all(["bulk-alpha", "bulk-beta", "bulk-gamma"].map(makePackage));
  await writeFile(settingsPath, JSON.stringify({
    packages: [alpha, { source: beta, ...off }, gamma],
  }));

  const response = await postPlugins({
    action: "disable",
    packages: [
      { source: alpha, scope: "global" },
      { source: beta, scope: "global" },
      { source: "npm:removed-since-load", scope: "global" },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.results, [
    { source: alpha, scope: "global" },
    { source: beta, scope: "global" },
    { source: "npm:removed-since-load", scope: "global", error: "Package is not configured" },
  ]);
  // gamma was not listed, so the bulk write leaves it alone.
  assert.deepEqual(await readPackages(), [{ source: alpha, ...off }, { source: beta, ...off }, gamma]);
  const disabled = Object.fromEntries(body.packages.map((pkg) => [pkg.source, pkg.disabled]));
  assert.deepEqual(disabled, { [alpha]: true, [beta]: true, [gamma]: false });
});

test("bulk enable restores disabled packages and keeps a filtered one's filters", async () => {
  const [alpha, beta] = await Promise.all(["bulk-alpha", "bulk-beta"].map(makePackage));
  const filtered = { source: beta, extensions: ["extensions/index.ts"] };
  await writeFile(settingsPath, JSON.stringify({ packages: [{ source: alpha, ...off }, filtered] }));

  const response = await postPlugins({
    action: "enable",
    packages: [{ source: alpha, scope: "global" }, { source: beta, scope: "global" }],
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.results.map((result) => result.error), [undefined, undefined]);
  assert.deepEqual(await readPackages(), [alpha, filtered]);
});

test("bulk toggles refuse an untrusted project's packages without stopping global ones", async () => {
  const alpha = await makePackage("bulk-alpha");
  const untrusted = join(root, "untrusted-project");
  await mkdir(join(untrusted, ".pi"), { recursive: true });
  const projectSettings = JSON.stringify({ packages: ["npm:project-only"] });
  await writeFile(join(untrusted, ".pi", "settings.json"), projectSettings);
  allowFileRoot(untrusted);
  await writeFile(settingsPath, JSON.stringify({ packages: [alpha] }));

  const response = await postPlugins({
    action: "disable",
    packages: [{ source: alpha, scope: "global" }, { source: "npm:project-only", scope: "project" }],
  }, untrusted);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.results[0].error, undefined);
  assert.match(body.results[1].error, /must be trusted/);
  assert.deepEqual(await readPackages(), [{ source: alpha, ...off }]);
  assert.equal(await readFile(join(untrusted, ".pi", "settings.json"), "utf8"), projectSettings);
});

test("bulk toggles report a settings file the SDK could not load instead of success", async () => {
  const alpha = await makePackage("bulk-alpha");
  await writeFile(settingsPath, `{ "packages": ["${alpha}"]`);

  const response = await postPlugins({ action: "disable", packages: [{ source: alpha, scope: "global" }] });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.ok(body.results[0].error.startsWith(settingsPath), body.results[0].error);
  assert.equal(await readFile(settingsPath, "utf8"), `{ "packages": ["${alpha}"]`);
  await writeFile(settingsPath, JSON.stringify({ packages: [] }));
});

test("bulk toggles reject malformed package lists and other actions", async () => {
  const notAList = await postPlugins({ action: "disable", packages: "npm:x" });
  assert.equal(notAList.status, 400);
  const missingSource = await postPlugins({ action: "disable", packages: [{ scope: "global" }] });
  assert.equal(missingSource.status, 400);
  const remove = await postPlugins({ action: "remove", packages: [{ source: "npm:x", scope: "global" }] });
  assert.equal(remove.status, 400);
});

test("bulk disable leaves a filtered package alone and says why", async () => {
  const [alpha, beta] = await Promise.all(["bulk-alpha", "bulk-beta"].map(makePackage));
  const filtered = { source: beta, extensions: ["extensions/index.ts"] };
  await writeFile(settingsPath, JSON.stringify({ packages: [alpha, filtered] }));

  const response = await postPlugins({
    action: "disable",
    packages: [{ source: alpha, scope: "global" }, { source: beta, scope: "global" }],
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.results[0].error, undefined);
  assert.match(body.results[1].error, /resource filters/);
  // Disabling would have emptied its lists, and enabling cannot restore them.
  assert.deepEqual(await readPackages(), [{ source: alpha, ...off }, filtered]);
});

test("enabling keeps an entry's own settings such as autoload", async () => {
  const [alpha, beta] = await Promise.all(["bulk-alpha", "bulk-beta"].map(makePackage));
  await writeFile(settingsPath, JSON.stringify({
    packages: [{ source: alpha, autoload: false, ...off }, { source: beta, autoload: false, ...off }],
  }));

  const single = await postPlugins({ action: "enable", source: alpha, scope: "global" });
  assert.equal(single.status, 200);
  const bulk = await postPlugins({ action: "enable", packages: [{ source: beta, scope: "global" }] });
  assert.equal(bulk.status, 200);

  assert.deepEqual(await readPackages(), [{ source: alpha, autoload: false }, { source: beta, autoload: false }]);
});
