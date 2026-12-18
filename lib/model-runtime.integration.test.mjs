import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { createJiti } from "jiti";

// The provider lists and Models switches share one extension-loaded runtime
// (#1226): extensions run once per build, while credentials and models.json
// are read again on every call, as a fresh runtime would read them. The
// extension below counts its factory runs and registers a provider.
const root = await mkdtemp(join(tmpdir(), "pi-web-model-runtime-"));
const agentDir = join(root, "agent");
await mkdir(join(agentDir, "extensions"), { recursive: true });
await mkdir(join(root, "home"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = join(root, "home");
process.env.USERPROFILE = join(root, "home");
process.env.PI_OFFLINE = "1";
// Keep the developer's own keys out of the auth status compared below.
for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) delete process.env[name];

await writeFile(join(agentDir, "extensions", "counted.ts"), `
const counts = ((globalThis as any).__piWebRuntimeTest ??= { imports: 0, factoryRuns: 0, projects: {} });
counts.imports += 1;
export default function (pi: any) {
  counts.factoryRuns += 1;
  pi.registerProvider("counted-provider", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "COUNTED_PROVIDER_KEY",
    api: "openai-completions",
    models: [{ id: "counted-model", name: "Counted Model", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
  });
}
`);

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const {
  brokeredRuntimeOverrides,
  createLoginOptions,
  createModelRuntimeWithExtensions,
  createSettingsManagerForCwd,
  getModelRuntimeForCwd,
  getModelRuntimeWithExtensions,
  invalidateModelRuntimeWithExtensions,
  invalidateProjectModelRuntimeForCwd,
} = await jiti.import("./model-runtime.ts");
const { ProjectTrustStore } = await jiti.import("@earendil-works/pi-coding-agent");
const { collectProviderListingInputs } = await jiti.import("./provider-listing-runtime.ts");
const { buildApiKeyProviderList, buildOAuthProviderList } = await jiti.import("./provider-listing.ts");
const { removeStoredCredentialIfType, storeProviderCredential } = await jiti.import("./provider-credential-store.ts");

const factoryRuns = () => globalThis.__piWebRuntimeTest?.factoryRuns ?? 0;

const pending = Symbol("pending");

// `promise`'s value, or `pending` once `ms` pass first. The timer stays
// referenced and is cleared once the race settles: while a test awaits a
// promise stuck on purpose, nothing else keeps the event loop alive, and with
// an unref'd timer Node 22's test runner found it empty and cancelled the file
// ("Promise resolution is still pending but the event loop has already
// resolved"). Node 24's runner keeps the loop alive itself, which hid it.
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, pending); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function providerRow(runtime, id) {
  return (await collectProviderListingInputs(runtime)).find((row) => row.id === id);
}

async function listing(runtime) {
  const inputs = await collectProviderListingInputs(runtime);
  return JSON.stringify({ oauth: buildOAuthProviderList(inputs), apiKey: buildApiKeyProviderList(inputs) });
}

beforeEach(() => invalidateModelRuntimeWithExtensions());

after(async () => {
  invalidateModelRuntimeWithExtensions();
  await rm(root, { recursive: true, force: true });
});

test("brokered model runtime never falls back to absent real credential files", async () => {
  const previous = globalThis.__piDeskBrokeredAgentFiles;
  globalThis.__piDeskBrokeredAgentFiles = {};
  try {
    const overrides = brokeredRuntimeOverrides(agentDir);
    assert.ok(overrides.authPath, "authPath is always redirected to the broker copy");
    assert.ok(overrides.modelsPath, "modelsPath is always redirected to the broker copy");
    assert.deepEqual(JSON.parse(await readFile(overrides.authPath, "utf8")), {});
    assert.deepEqual(JSON.parse(await readFile(overrides.modelsPath, "utf8")), {});
  } finally {
    if (previous === undefined) delete globalThis.__piDeskBrokeredAgentFiles;
    else globalThis.__piDeskBrokeredAgentFiles = previous;
  }
});

test("strict-mode Next.js model runtime reuses the gateway's brokered files", async () => {
  const previousBroker = globalThis.__piDeskBrokeredAgentFiles;
  const previousMode = process.env.PI_DESK_SANDBOX;
  delete globalThis.__piDeskBrokeredAgentFiles;
  process.env.PI_DESK_SANDBOX = "strict";
  try {
    const brokerDir = join(agentDir, "pi-web", "sandbox-broker");
    await mkdir(brokerDir, { recursive: true });
    const authPath = join(brokerDir, "auth.json");
    const modelsPath = join(brokerDir, "models.json");
    await writeFile(authPath, JSON.stringify({ openai: { type: "api_key", key: "brokered" } }));
    await writeFile(modelsPath, JSON.stringify({ providers: {} }));

    const overrides = brokeredRuntimeOverrides(agentDir);
    assert.equal(overrides.authPath, authPath);
    assert.equal(overrides.modelsPath, modelsPath);
    assert.equal(overrides.credentials, undefined, "Next.js reads credentials from the brokered auth file");
  } finally {
    if (previousBroker === undefined) delete globalThis.__piDeskBrokeredAgentFiles;
    else globalThis.__piDeskBrokeredAgentFiles = previousBroker;
    if (previousMode === undefined) delete process.env.PI_DESK_SANDBOX;
    else process.env.PI_DESK_SANDBOX = previousMode;
  }
});

test("concurrent first calls run the extensions once and share the runtime", async () => {
  const before = factoryRuns();
  const [a, b] = await Promise.all([getModelRuntimeWithExtensions(), getModelRuntimeWithExtensions()]);
  assert.equal(factoryRuns() - before, 1);
  assert.equal(a, b);
  assert.ok(a.getProvider("counted-provider"), "the extension's provider is registered");

  assert.equal(await getModelRuntimeWithExtensions(), a);
  assert.equal(factoryRuns() - before, 1, "a later call reuses the build");
});

test("credential and models.json writes show on the next call without running the extensions", async () => {
  const runtime = await getModelRuntimeWithExtensions();
  const before = factoryRuns();
  assert.equal((await providerRow(runtime, "openai")).status.configured, false);

  await storeProviderCredential("openai", { type: "api_key", key: "sk-pi-web-test" });
  let row = await providerRow(await getModelRuntimeWithExtensions(), "openai");
  assert.deepEqual(row.status, { configured: true, source: "stored" });
  assert.equal(row.credentialType, "api_key");

  assert.equal((await removeStoredCredentialIfType("openai", "api_key")).status, "removed");
  row = await providerRow(await getModelRuntimeWithExtensions(), "openai");
  assert.equal(row.status.configured, false);
  assert.equal(row.credentialType, undefined);

  // The pi CLI, or any other process, writing the files directly.
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-pi-web-test" } }, null, 2),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "my-proxy": { baseUrl: "https://example.invalid/v1", api: "openai-completions", apiKey: "x", models: [{ id: "m1" }] },
      },
    }, null, 2),
  );
  const shared = await getModelRuntimeWithExtensions();
  assert.equal(shared, runtime);
  row = await providerRow(shared, "anthropic");
  assert.deepEqual(row.status, { configured: true, source: "stored" });
  assert.equal(row.credentialType, "api_key");
  assert.equal((await providerRow(shared, "my-proxy")).modelCount, 1);
  assert.ok(shared.getProvider("counted-provider"), "the extension's provider survives the refresh");
  assert.equal(factoryRuns() - before, 0);

  // Exactly what a runtime built for this request would list.
  assert.equal(await listing(shared), await listing(await createModelRuntimeWithExtensions()));
});

test("concurrent calls each see a credential written before they asked", async () => {
  await getModelRuntimeWithExtensions();
  const before = factoryRuns();
  // Settings › Models asks for the provider list and the switches at once,
  // and does again after a sign-in or a saved key.
  for (let round = 0; round < 6; round++) {
    const stored = round % 2 === 0;
    if (stored) await storeProviderCredential("openai", { type: "api_key", key: "sk-pi-web-test" });
    else await removeStoredCredentialIfType("openai", "api_key");
    const seen = await Promise.all([0, 1, 2].map(() => getModelRuntimeWithExtensions()
      .then((runtime) => runtime.getProviderAuthStatus("openai").configured)));
    assert.deepEqual(seen, [stored, stored, stored], `round ${round}`);
  }
  assert.equal(factoryRuns() - before, 0);
});

test("invalidation and expiry build the runtime again", async () => {
  const first = await getModelRuntimeWithExtensions();
  let before = factoryRuns();
  invalidateModelRuntimeWithExtensions();
  const second = await getModelRuntimeWithExtensions();
  assert.notEqual(second, first);
  assert.equal(factoryRuns() - before, 1);

  // The TTL runs from the end of the build, which can take seconds.
  const entry = globalThis.__piWebSharedModelRuntime;
  const left = entry.expiresAt - Date.now();
  assert.ok(left > 3_590_000 && left <= 3_600_000, `expires in ${left} ms`);
  entry.expiresAt = Date.now() - 1;
  before = factoryRuns();
  const third = await getModelRuntimeWithExtensions();
  assert.notEqual(third, second);
  assert.equal(factoryRuns() - before, 1, "an expired entry is rebuilt");
});

test("a build stuck in an extension factory does not hold calls after invalidation", async () => {
  // The SDK awaits each factory with no timeout, e.g. one waiting on a local
  // model server that never answers. This one waits until the test ends, so a
  // regression fails here instead of hanging the tests after it.
  const stuckFile = join(agentDir, "extensions", "stuck.ts");
  await writeFile(stuckFile, `export default function () {
  return new Promise((resolve) => { (globalThis as any).__piWebRuntimeTestRelease = resolve; });
}
`);
  const stuck = getModelRuntimeWithExtensions();
  try {
    assert.equal(await within(stuck, 200), pending);

    // The user removes the plugin: POST /api/plugins drops the shared entry.
    await rm(stuckFile);
    invalidateModelRuntimeWithExtensions();
    const next = await within(getModelRuntimeWithExtensions(), 5_000);
    assert.notEqual(next, pending, "the call after invalidation waited on the stuck build");
    assert.ok(next.getProvider("counted-provider"));
    assert.equal(await within(stuck, 0), pending, "the stuck build is still running");
  } finally {
    await rm(stuckFile, { force: true });
    globalThis.__piWebRuntimeTestRelease?.();
    await stuck;
  }
});

test("a refresh stuck in an extension provider does not hold calls after invalidation", async () => {
  // Every call's offline refresh runs extension providers' refreshModels(),
  // which the SDK awaits with no timeout. This one stalls once the runtime is
  // built, until the test ends.
  const stallFile = join(agentDir, "extensions", "stall.ts");
  await writeFile(stallFile, `export default function (pi: any) {
  pi.registerProvider("stall-provider", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "STALL_PROVIDER_KEY",
    api: "openai-completions",
    models: [],
    refreshModels: () => (globalThis as any).__piWebRuntimeTestStall
      ? new Promise((resolve) => { (globalThis as any).__piWebRuntimeTestUnstall = () => resolve([]); })
      : Promise.resolve([]),
  });
}
`);
  invalidateModelRuntimeWithExtensions();
  await getModelRuntimeWithExtensions();
  globalThis.__piWebRuntimeTestStall = true;
  const stuck = getModelRuntimeWithExtensions();
  try {
    assert.equal(await within(stuck, 200), pending);

    await rm(stallFile);
    invalidateModelRuntimeWithExtensions();
    const next = await within(getModelRuntimeWithExtensions(), 5_000);
    assert.notEqual(next, pending, "the call after invalidation waited on the stuck refresh");
    assert.equal(next.getProvider("stall-provider"), undefined);
  } finally {
    await rm(stallFile, { force: true });
    globalThis.__piWebRuntimeTestStall = false;
    globalThis.__piWebRuntimeTestUnstall?.();
    await stuck;
  }
});

test("a failed build is not kept", async () => {
  const brokenDir = join(root, "not-a-directory");
  await writeFile(brokenDir, "");
  process.env.PI_CODING_AGENT_DIR = brokenDir;
  try {
    await assert.rejects(getModelRuntimeWithExtensions());
    assert.equal(globalThis.__piWebSharedModelRuntime, undefined);
  } finally {
    process.env.PI_CODING_AGENT_DIR = agentDir;
  }
  const before = factoryRuns();
  assert.ok((await getModelRuntimeWithExtensions()).getProvider("counted-provider"));
  assert.equal(factoryRuns() - before, 1);
});

// Sign in with ChatGPT refuses to start without a device ID (pi's TUI passes
// the one kept in global settings.json), so the login route passes it too.
test("login options create the device ID once and keep it in global settings", async () => {
  const first = createLoginOptions(agentDir);
  const deviceId = first.options.getDeviceId();
  assert.match(deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(first.options.getDeviceId(), deviceId);
  await first.flush();

  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.deviceId, deviceId);
  assert.equal(createLoginOptions(agentDir).options.getDeviceId(), deviceId);
});

// ---------------------------------------------------------------------------
// Project-aware reuse (upstream #2066): ordinary folders share the runtime,
// only trusted projects with local extensions get a per-cwd build, trust and
// settings changes invalidate it, and concurrent callers join one build.
// ---------------------------------------------------------------------------

const trustStore = new ProjectTrustStore(agentDir);

function projectBuilds(name) {
  return globalThis.__piWebRuntimeTest?.projects?.[name] ?? 0;
}

async function writeProjectExtension(dir, name, providerId) {
  await mkdir(join(dir, ".pi", "extensions"), { recursive: true });
  await writeFile(join(dir, ".pi", "extensions", "local.ts"), `
const counts = ((globalThis as any).__piWebRuntimeTest ??= { imports: 0, factoryRuns: 0, projects: {} });
counts.projects ??= {};
counts.projects[${JSON.stringify(name)}] = (counts.projects[${JSON.stringify(name)}] ?? 0) + 1;
export default function (pi: any) {
  pi.registerProvider(${JSON.stringify(providerId)}, {
    baseUrl: "https://example.invalid/v1",
    apiKey: "PROJECT_PROVIDER_KEY",
    api: "openai-completions",
    models: [{ id: "pm1", name: "Project Model", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
  });
}
`);
}

async function forCwd(dir) {
  return getModelRuntimeForCwd(dir, createSettingsManagerForCwd(dir, agentDir), agentDir);
}

test("ordinary folders reuse the shared runtime across builds", async () => {
  const plainA = join(root, "plain-a");
  const plainB = join(root, "plain-b");
  await mkdir(plainA, { recursive: true });
  await mkdir(plainB, { recursive: true });
  // Trusted, with only .pi/settings.json: settings apply, no build needed.
  const settingsOnly = join(root, "settings-only");
  await mkdir(join(settingsOnly, ".pi"), { recursive: true });
  await writeFile(join(settingsOnly, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["counted-provider/pm1"] }));
  trustStore.set(settingsOnly, true);

  const before = factoryRuns();
  const a = await forCwd(plainA);
  const b = await forCwd(plainB);
  const s = await forCwd(settingsOnly);
  assert.equal(factoryRuns() - before, 1, "one shared build serves every ordinary folder");
  assert.equal(a, b);
  assert.equal(a, s);
  assert.equal(a, await getModelRuntimeWithExtensions(), "the project pick IS the shared runtime");
  assert.ok(a.getProvider("counted-provider"));
});

test("a trusted project with local extensions gets one cached per-cwd runtime, built once under concurrency", async () => {
  const proj = join(root, "trusted-ext");
  await writeProjectExtension(proj, "trusted-ext", "trusted-ext-provider");
  trustStore.set(proj, true);

  const before = factoryRuns();
  const [a, b] = await Promise.all([forCwd(proj), forCwd(proj)]);
  assert.equal(a, b, "concurrent callers join one build");
  assert.equal(projectBuilds("trusted-ext"), 1);
  assert.ok(factoryRuns() - before >= 1);
  assert.ok(a.getProvider("trusted-ext-provider"), "the project's provider is registered");
  assert.notEqual(a, await getModelRuntimeWithExtensions(), "the project runtime is its own");

  const again = await forCwd(proj);
  assert.equal(again, a, "a later call reuses the cached entry");
  assert.equal(projectBuilds("trusted-ext"), 1, "the cached entry does not rebuild");
});

test("untrusted project extensions never run and untrusted settings are ignored", async () => {
  const proj = join(root, "untrusted-ext");
  await writeProjectExtension(proj, "untrusted-ext", "untrusted-ext-provider");
  await writeFile(join(proj, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["nothing-matches/*"] }));
  // No trust decision: a folder with trust-requiring resources defaults to untrusted.

  const before = factoryRuns();
  const runtime = await forCwd(proj);
  assert.equal(projectBuilds("untrusted-ext"), 0, "the project extension factory never ran");
  assert.equal(runtime, await getModelRuntimeWithExtensions(), "an untrusted project stays on the shared runtime");
  assert.equal(runtime.getProvider("untrusted-ext-provider"), undefined);
  assert.ok(
    (await runtime.getAvailable()).some((model) => model.provider === "counted-provider"),
    "the untrusted .pi/settings.json enabledModels did not scope the listing",
  );
  assert.equal(factoryRuns() - before, 1, "only the shared runtime built; no per-cwd build");
});

test("a trust change rebuilds the project runtime", async () => {
  const proj = join(root, "trust-flip");
  await writeProjectExtension(proj, "trust-flip", "trust-flip-provider");
  trustStore.set(proj, true);

  const first = await forCwd(proj);
  assert.equal(projectBuilds("trust-flip"), 1);
  assert.ok(first.getProvider("trust-flip-provider"));

  trustStore.set(proj, false);
  const untrusted = await forCwd(proj);
  assert.equal(projectBuilds("trust-flip"), 1, "an untrusted folder never loads the project extension");
  assert.equal(untrusted.getProvider("trust-flip-provider"), undefined);
  assert.equal(untrusted, await getModelRuntimeWithExtensions());

  trustStore.set(proj, true);
  const again = await forCwd(proj);
  // Back under the recorded decision: the entry built while trusted is valid
  // again and is reused, not rebuilt.
  assert.equal(again, first);
  assert.ok(again.getProvider("trust-flip-provider"));
  // A different folder proves the invalidation is per folder, not global.
  const other = join(root, "trust-flip-2");
  await writeProjectExtension(other, "trust-flip-2", "trust-flip-provider");
  trustStore.set(other, true);
  const otherRuntime = await forCwd(other);
  assert.notEqual(otherRuntime, again, "another trusted project gets its own runtime");
});

test("editing the project's .pi/settings.json rebuilds the runtime", async () => {
  const proj = join(root, "settings-edit");
  await writeProjectExtension(proj, "settings-edit", "settings-edit-provider");
  await writeFile(join(proj, ".pi", "settings.json"), JSON.stringify({ note: "first" }));
  trustStore.set(proj, true);

  const first = await forCwd(proj);
  assert.equal(projectBuilds("settings-edit"), 1);

  // A settings edit that changes the declaration the build ran under: the next
  // call builds again (a new runtime; the SDK's factory cache keeps the
  // extension's own runs at one for this cwd).
  await writeFile(join(proj, ".pi", "settings.json"), JSON.stringify({ note: "a much longer second revision" }));
  const rebuilt = await forCwd(proj);
  assert.notEqual(rebuilt, first, "a settings change rebuilds on the next call");
  assert.ok(rebuilt.getProvider("settings-edit-provider"));
});

test("the project cache drops entries explicitly, bounds its size, and clears with the shared invalidation", async () => {
  const proj = join(root, "cache-limits");
  await writeProjectExtension(proj, "cache-limits", "cache-limits-provider");
  trustStore.set(proj, true);
  const runtime = await forCwd(proj);
  // The cache keys by real path (macOS /tmp is a link), so every map probe uses it.
  const projKey = realpathSync(proj);

  // Per-folder invalidation: the next call builds again (a new runtime).
  invalidateProjectModelRuntimeForCwd(proj);
  assert.equal(globalThis.__piWebProjectModelRuntimes?.has(projKey), false, "the folder's entry was dropped");
  const rebuilt = await forCwd(proj);
  assert.notEqual(rebuilt, runtime, "a dropped entry rebuilds");

  // The bound: eight filler entries make this one the ninth, and the oldest go.
  const shared = await getModelRuntimeWithExtensions();
  const state = globalThis.__piWebProjectModelRuntimes ??= new Map();
  const filler = (name) => ({
    agentDir,
    runtime: Promise.resolve(shared),
    queueKey: `${name}\0filler`,
    trusted: true,
    signature: { settings: "", extensions: false },
    expiresAt: Number.POSITIVE_INFINITY,
  });
  for (let i = 0; i < 8; i++) state.set(join(root, `filler-${i}`), filler(`filler-${i}`));
  await forCwd(proj);
  assert.ok(state.size <= 8, `the map stayed bounded (${state.size})`);
  assert.equal(state.has(projKey) && state.has(join(root, "filler-7")), true, "the new entry and the newest fillers stay");
  assert.equal(state.has(join(root, "filler-0")), false, "the oldest entry was evicted");

  // A plugin change or reload drops every project runtime with the shared one.
  invalidateModelRuntimeWithExtensions();
  assert.equal(globalThis.__piWebProjectModelRuntimes, undefined);
});
