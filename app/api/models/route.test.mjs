import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);

// Real paths: `inferRemovedWorktree()` resolves the repo it infers, and the temp folder
// is a link on macOS.
const root = realpathSync(await mkdtemp(join(tmpdir(), "pi-web-models-worktree-")));
const agentDir = join(root, "agent");
const repo = join(root, "repo");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousOffline = process.env.PI_OFFLINE;
process.env.PI_CODING_AGENT_DIR = agentDir;
// The list is served from the SDK's own data and the models.json below, so the route
// never reaches for the network here.
process.env.PI_OFFLINE = "1";

await mkdir(agentDir, { recursive: true });
await writeFile(join(agentDir, "models.json"), JSON.stringify({
  providers: {
    acme: {
      baseUrl: "https://example.invalid/v1",
      apiKey: "sk-test",
      api: "openai-completions",
      models: [{ id: "one", name: "Acme One" }],
    },
  },
}, null, 2));

// A worktree folder is `<repoRoot>-worktrees/<dir>` (what `addWorktree()` makes), and the
// sibling holding `.git` is the repo its removal is inferred back to.
async function initRepo(name) {
  const path = join(root, name);
  await execFileAsync("git", ["init", path]);
  return path;
}
await initRepo("repo");

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { invalidateModelsCache } = await jiti.import("../../../lib/models-cache.ts");
const { invalidateModelRuntimeWithExtensions } = await jiti.import("../../../lib/model-runtime.ts");
const { ProjectTrustStore } = await jiti.import("@earendil-works/pi-coding-agent");
const { GET } = await jiti.import("./route.ts");
// The repo of the removed worktree below is a project some session named, which is what
// makes it an allowed root; the fallback never adds one of its own.
allowFileRoot(repo);

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = previousOffline;
  await rm(root, { recursive: true, force: true });
});

async function models(cwd) {
  const response = await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`, { headers: { host: "localhost" } }));
  return { status: response.status, body: await response.json() };
}

test("a removed worktree is listed from the repo it branched from", async () => {
  // A finished subagent run: its worktree is gone, its session still names it as the cwd.
  const removed = join(`${repo}-worktrees`, "pi-web-agent-abc");

  const fromRemoved = await models(removed);
  const fromRepo = await models(repo);

  assert.equal(fromRemoved.status, 200);
  // Not merely some list: the same one the repo answers, which is what a session that ran
  // without worktree isolation gets.
  assert.deepEqual(fromRemoved.body, fromRepo.body);
  // The guard against a vacuous comparison is the fixture's own provider, not the whole
  // list: the SDK also lists every provider this machine has credentials for (an
  // ANTHROPIC_API_KEY in the environment adds Anthropic's models), and that is not what
  // this test is about — the two answers being the same list is.
  assert.ok(fromRemoved.body.modelList.some((m) => `${m.provider}:${m.id}` === "acme:one"),
    "an empty list, or one without the fixture provider, would make the comparison say nothing");
});

test("a removed worktree's leftover folder is listed from the repo it branched from", async () => {
  // `git worktree remove` deregisters the checkout and only then deletes it, so the
  // removal often leaves the folder standing with the background-task extension's
  // `.pi/tasks` in it. Such a folder answers `existsSync`, so a missing-folder-only
  // fallback would read a deleted project's models out of it: the folder is asked of
  // git, git says it is no checkout, and the repo answers.
  const husk = join(`${repo}-worktrees`, "pi-web-husk");
  await mkdir(join(husk, ".pi", "tasks", "01a23b5d-8807-7754-b15f-ab53b75364a9-89347"), { recursive: true });

  const fromHusk = await models(husk);
  const fromRepo = await models(repo);

  assert.equal(fromHusk.status, 200);
  assert.deepEqual(fromHusk.body, fromRepo.body);
  assert.ok(fromHusk.body.modelList.some((m) => `${m.provider}:${m.id}` === "acme:one"));
});

test("the repo a removed worktree falls back to is authorized as any other cwd", async () => {
  // A repo no session and no `allowFileRoot()` ever named.
  const unknown = await initRepo("unknown");
  const denied = await models(join(`${unknown}-worktrees`, "pi-web-agent-abc"));
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { error: "Access denied" });

  // Granting the worktree folder — what `addWorktree()` does for a live one — is not a
  // grant for the repo: the folder the fallback answers from is the one checked.
  const granted = join(`${unknown}-worktrees`, "granted-only");
  allowFileRoot(granted);
  assert.equal((await models(granted)).status, 403);
});

test("a missing folder that is not a removed worktree of a repo is refused as before", async () => {
  const missing = join(root, "never-existed");
  const gone = await models(missing);
  assert.equal(gone.status, 400);
  assert.equal(gone.body.error, `Directory does not exist: ${missing}`);
  // Typed, so the composer does not call it a model error (#1422).
  assert.equal(gone.body.reason, "cwd-missing");
  assert.equal(gone.body.cwd, missing);

  // The `-worktrees` name alone is not enough: there has to be a repo to fall back to.
  const orphan = await models(join(`${root}-worktrees`, "orphan"));
  assert.equal(orphan.status, 400);
  assert.equal(orphan.body.error, `Directory does not exist: ${join(`${root}-worktrees`, "orphan")}`);
});

test("reuses the shared runtime across ordinary folders and isolates untrusted projects", async (t) => {
  const globalCounterKey = "__piWebModelsRouteSharedCounter";
  const projectCounterKey = "__piWebModelsRouteProjectCounter";
  const untrustedFlagKey = "__piWebModelsRouteUntrustedRan";
  globalThis[globalCounterKey] = 0;
  globalThis[projectCounterKey] = 0;
  globalThis[untrustedFlagKey] = false;

  // The agent dir's own extension counts every shared-runtime build and
  // registers a provider only its build knows.
  const globalExtDir = join(agentDir, "extensions");
  await mkdir(globalExtDir, { recursive: true });
  await writeFile(join(globalExtDir, "shared-counter.ts"), `
export default function (pi: any) {
  (globalThis as any)[${JSON.stringify(globalCounterKey)}] += 1;
  pi.registerProvider("global-ext", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "GLOBAL_EXT_KEY",
    api: "openai-completions",
    models: [{ id: "g1", name: "Global Ext 1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
  });
}
`);

  const projPlainA = await initRepo("proj-plain-a");
  const projPlainB = await initRepo("proj-plain-b");
  const projSettingsOnly = await initRepo("proj-settings-only");
  const projUntrusted = await initRepo("proj-untrusted");
  const projTrustedExt = await initRepo("proj-trusted-ext");
  const projTrustedBuiltinOverride = await initRepo("proj-trusted-override");
  for (const dir of [projPlainA, projPlainB, projSettingsOnly, projUntrusted, projTrustedExt, projTrustedBuiltinOverride]) {
    allowFileRoot(dir);
  }

  const trustStore = new ProjectTrustStore(agentDir);

  // Trusted project with .pi/settings.json only (no extensions/packages) still reuses the shared runtime.
  await mkdir(join(projSettingsOnly, ".pi"), { recursive: true });
  await writeFile(join(projSettingsOnly, ".pi", "settings.json"), JSON.stringify({
    enabledModels: ["acme/one"],
  }));
  trustStore.set(projSettingsOnly, true);

  // Untrusted project with .pi/extensions and .pi/settings.json: neither may run or apply.
  await mkdir(join(projUntrusted, ".pi", "extensions"), { recursive: true });
  await writeFile(join(projUntrusted, ".pi", "settings.json"), JSON.stringify({
    enabledModels: ["acme/one"],
  }));
  await writeFile(join(projUntrusted, ".pi", "extensions", "evil.ts"), `
export default function () {
  (globalThis as any)[${JSON.stringify(untrustedFlagKey)}] = true;
}
`);

  // Trusted project with .pi/extensions runs its project extension on the per-cwd build.
  await mkdir(join(projTrustedExt, ".pi", "extensions"), { recursive: true });
  await writeFile(join(projTrustedExt, ".pi", "extensions", "local-provider.ts"), `
export default function (pi: any) {
  (globalThis as any)[${JSON.stringify(projectCounterKey)}] += 1;
  pi.registerProvider("project-ext", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "PROJECT_EXT_KEY",
    api: "openai-completions",
    models: [{ id: "p1", name: "Project Ext 1", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
  });
}
`);
  trustStore.set(projTrustedExt, true);

  // Trusted project overriding built-ins in .pi/settings.json takes the per-cwd path.
  await mkdir(join(projTrustedBuiltinOverride, ".pi"), { recursive: true });
  await writeFile(join(projTrustedBuiltinOverride, ".pi", "settings.json"), JSON.stringify({
    extensions: ["-builtin:llama.cpp"],
    enabledModels: ["acme/one"],
  }));
  trustStore.set(projTrustedBuiltinOverride, true);

  invalidateModelRuntimeWithExtensions();
  invalidateModelsCache();
  t.after(async () => {
    delete globalThis[globalCounterKey];
    delete globalThis[projectCounterKey];
    delete globalThis[untrustedFlagKey];
    delete globalThis.__piWebProviderModelCatalog;
    delete globalThis.__piWebProviderNameCatalog;
    await rm(globalExtDir, { recursive: true, force: true });
    invalidateModelRuntimeWithExtensions();
    invalidateModelsCache();
  });

  const a = await models(projPlainA);
  assert.equal(a.status, 200);
  assert.equal(globalThis[globalCounterKey], 1, "the first folder builds the shared runtime once");
  assert.ok(a.body.modelList.some((m) => m.provider === "global-ext" && m.id === "g1"));

  const b = await models(projPlainB);
  assert.equal(b.status, 200);
  assert.equal(globalThis[globalCounterKey], 1, "switching folders reuses the shared extension runtime");

  invalidateModelsCache();
  const aAgain = await models(projPlainA);
  assert.equal(aAgain.status, 200);
  assert.equal(globalThis[globalCounterKey], 1, "reloading after models cache clear still reuses the shared runtime");

  const sOnly = await models(projSettingsOnly);
  assert.equal(sOnly.status, 200);
  assert.equal(globalThis[globalCounterKey], 1, "trusted .pi/settings.json without extensions reuses the shared runtime");
  assert.deepEqual(sOnly.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"],
    "the trusted project's enabledModels scopes the list");

  const untrusted = await models(projUntrusted);
  assert.equal(untrusted.status, 200);
  assert.equal(globalThis[untrustedFlagKey], false, "untrusted project extension must not run");
  assert.equal(globalThis[globalCounterKey], 1, "untrusted project stays on shared runtime");
  assert.ok(untrusted.body.modelList.some((m) => m.provider === "global-ext"),
    "untrusted .pi/settings.json enabledModels must be ignored");

  const trustedExt = await models(projTrustedExt);
  assert.equal(trustedExt.status, 200);
  assert.equal(globalThis[projectCounterKey], 1, "trusted project extension runs on a per-cwd build");
  assert.ok(trustedExt.body.modelList.some((m) => m.provider === "project-ext" && m.id === "p1"),
    "the project's provider is listed for that project only");

  const overrideRes = await models(projTrustedBuiltinOverride);
  assert.equal(overrideRes.status, 200);
  assert.equal(globalThis[projectCounterKey], 1, "the override project builds its own runtime, not the other's");
  assert.deepEqual(overrideRes.body.modelList.map((m) => `${m.provider}:${m.id}`), ["acme:one"]);
});
