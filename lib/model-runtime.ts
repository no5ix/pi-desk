import {
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { existingBrokeredFile, getBrokeredAgentFiles, materializeBrokeredFile, hasBrokeredAgentFiles } from "./sandbox/agent-files";
import { requestBrokerRefresh } from "./sandbox/broker-refresh.mjs";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { rememberProviderModels } from "./deferred-provider-models";
import { serializeByKey } from "./key-serializer";
import { llamaCppExtension } from "./pi-sdk-internals";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { realPathOrResolved } from "./paths";

/**
 * ModelRuntime that also includes providers registered by extensions (an
 * extension that calls `registerProvider` / `createProvider` during resource
 * loading). A bare `ModelRuntime.create()` only knows built-in providers plus
 * models.json, so extension-registered providers were invisible to the
 * provider-listing and auth routes.
 *
 * The agent dir acts as cwd so project-local extensions stay out; global
 * package extensions always load. Every call runs every extension factory, so
 * routes that only read the runtime use `getModelRuntimeWithExtensions()`.
 * The OAuth login stream and the catalog refresh build their own: `login()`
 * and a network `refresh()` change the runtime they run on, for seconds.
 */
export async function createModelRuntimeWithExtensions(
  modelRuntime?: ModelRuntime,
): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const runtime = modelRuntime ?? await ModelRuntime.create({
    ...brokeredRuntimeOverrides(agentDir),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const services = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    modelRuntime: runtime,
    resourceLoaderOptions: {
      extensionFactories: [llamaCppExtension],
      // Only the ModelRuntime is needed here: skip scanning skills, prompts,
      // themes and context files.
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  await rememberProviderModels(services.modelRuntime);
  return services.modelRuntime;
}

/**
 * A SettingsManager for `cwd` honoring project trust without running any
 * extension or scanning skills/prompts/themes: the folder's decision, as a
 * session's settings are (`startRpcSession()`,
 * `createEnabledModelsSettingsManager()`). Enumerating models must never load
 * a repository's extensions merely to read its settings (#236).
 */
/** 
 * A CredentialStore seeded from the launcher-brokered auth.json snapshot. The 
 * sandbox denies this process the real auth.json, so the brokered copy is the 
 * only credential source; refreshes and logins mutate the memory store (persisting 
 * goes through the web login routes, which run outside the sandbox). 
 */ 
 export function brokeredCredentialStore(authJson: Record<string, unknown>): CredentialStore { 
   const store = new InMemoryCredentialStore(); 
   for (const [providerId, credential] of Object.entries(authJson)) { 
     void store.modify(providerId, async () => credential as Credential); 
   } 
   return store; 
 } 
 
 /** 
  * ModelRuntime.create() overrides for a sandboxed worker: credentials from the 
 * brokered snapshot, and file reads aimed at the materialized broker copies. An 
 * unsandboxed process gets an empty object and keeps reading the real files. 
 */ 
 export function brokeredRuntimeOverrides(agentDir: string): { 
   credentials?: CredentialStore; 
   authPath?: string; 
   modelsPath?: string; 
 } { 
   const brokered = getBrokeredAgentFiles();
   if (brokered) {
     // The trusted launcher wrote the broker copies at spawn
     // (materializeBrokerSnapshotFiles); this worker only reads them - the broker
     // directory is write-denied to every sandboxed process. Next.js is a descendant
     // under the same Seatbelt profile, and it has no broker fd of its own, so it
     // consumes those same host-written copies.
     const authPath = materializeBrokeredFile(agentDir, "auth_json");
     const modelsPath = materializeBrokeredFile(agentDir, "models_json");
     if (!authPath || !modelsPath) throw new Error("brokered model configuration is unavailable");
     return {
       credentials: brokeredCredentialStore(brokered.auth_json ?? {}),
       authPath,
       modelsPath,
     };
   }

   if (process.env.PI_DESK_SANDBOX === "strict") {
     // Next.js has no in-memory snapshot: it must use the copies materialized
     // by runtime/start.mjs. Never let the SDK probe the protected real files.
     const authPath = existingBrokeredFile(agentDir, "auth_json");
     const modelsPath = existingBrokeredFile(agentDir, "models_json");
     if (!authPath || !modelsPath) {
       throw new Error("strict sandbox model runtime is missing the gateway's brokered configuration");
     }
     return { authPath, modelsPath };
   }

   // An unsandboxed process keeps the SDK's normal agent-dir file resolution.
   return {}; 
 } 
 /**
 * In a sandboxed worker the SDK's model catalog, credentials and MCP config come
 * only from the host-written broker copies, which are minted at spawn. A
 * long-running worker must ask the trusted child launcher to re-snapshot them
 * before every offline `ModelRuntime.refresh()`: `refresh({ allowNetwork: false })`
 * re-reads the copies, so without this the catalog, a fresh sign-in and an
 * edited mcp.json are invisible for the worker's whole life, and a new session
 * starts on a model the provider has already removed (the composer shows the
 * fresh catalog, the send answers `404 model_not_found`).
 *
 * Unsandboxed processes (the dev web, the desktop web when unsandboxed) read the
 * real files and skip this. Every failure keeps the spawn-time copies: the
 * worker degrades to the old behaviour, never to a dead session.
 */
export async function refreshBrokeredFilesFromHost(): Promise<void> {
  if (!hasBrokeredAgentFiles()) return;
  try {
    await requestBrokerRefresh();
  } catch {
    // The client resolves null on every failure; a throw would be a bug in it.
    // A vanished launcher leaves the spawn-time copies.
  }
}

export function createSettingsManagerForCwd(cwd: string, agentDir = getAgentDir()): SettingsManager {
  return SettingsManager.create(cwd, agentDir, { projectTrusted: getProjectTrustStatus(cwd, agentDir).trusted });
}

/**
 * Whether `cwd` is trusted and declares project-local extensions or packages
 * that need a per-cwd extension load instead of the shared runtime.
 */
export function hasProjectExtensionOverrides(cwd: string, settingsManager: SettingsManager): boolean {
  if (!cwd || !settingsManager.isProjectTrusted()) return false;
  const project = settingsManager.getProjectSettings();
  return Boolean(
    (project.extensions && project.extensions.length > 0)
    || (project.packages && project.packages.length > 0)
    || existsSync(join(cwd, ".pi", "extensions")),
  );
}

interface ProjectResourceSignature {
  /** `mtimeMs:size` of `.pi/settings.json`, "" when there is none. */
  settings: string;
  /** Whether `.pi/extensions` exists. */
  extensions: boolean;
}

interface ProjectModelRuntimeEntry {
  agentDir: string;
  runtime: Promise<ModelRuntime>;
  /** This entry's refresh queue, so a refresh stuck in an extension holds no later entry. */
  queueKey: string;
  /** The trust decision the build ran under; a change rebuilds the entry. */
  trusted: boolean;
  signature: ProjectResourceSignature;
  /** Infinity while the runtime is being built, so every caller joins that build. */
  expiresAt: number;
}

declare global {
  var __piWebProjectModelRuntimes: Map<string, ProjectModelRuntimeEntry> | undefined;
}

// Same reasoning as the shared entry's TTL: a backstop for changes made outside
// Pi Web. A trust change or a project settings edit invalidates through the
// entry's recorded decision and signature, at the next call.
const PROJECT_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
/**
 * How many per-project runtimes stay cached. Each one holds its project's
 * extension registrations, and the SDK imports extensions synchronously, so
 * the oldest entries go first rather than growing without bound.
 */
const MAX_PROJECT_MODEL_RUNTIME_ENTRIES = 8;
const PROJECT_REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:project-model-runtime-refresh");

function projectModelRuntimeState(): Map<string, ProjectModelRuntimeEntry> {
  globalThis.__piWebProjectModelRuntimes ??= new Map();
  return globalThis.__piWebProjectModelRuntimes;
}

function projectResourceSignature(cwd: string): ProjectResourceSignature {
  let settings = "";
  try {
    const stat = statSync(join(cwd, ".pi", "settings.json"));
    settings = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // No .pi/settings.json (or unreadable): the empty signature matches only itself.
  }
  let extensions = false;
  try {
    extensions = statSync(join(cwd, ".pi", "extensions")).isDirectory();
  } catch {
    // No .pi/extensions.
  }
  return { settings, extensions };
}

/**
 * The extension-loaded ModelRuntime for `cwd`.
 *
 * Folders without trusted project-local extensions/packages reuse the
 * process-shared runtime (`getModelRuntimeWithExtensions()`), which refreshes
 * `models.json`, `auth.json` and `models-store.json` offline without
 * re-importing extensions or clearing the SDK's single-cwd extension factory
 * cache across folders (upstream #2066). Only a trusted project that declares
 * extensions or packages gets a per-cwd build, and those are cached per
 * folder: concurrent callers join one build, a trust change or a
 * `.pi/settings.json` edit rebuilds the entry on the next call, and the
 * bounded, TTL'd map never retains a project's runtime indefinitely.
 */
export async function getModelRuntimeForCwd(
  cwd: string,
  settingsManager: SettingsManager,
  agentDir = getAgentDir(),
): Promise<ModelRuntime> {
  if (!hasProjectExtensionOverrides(cwd, settingsManager)) {
    return getModelRuntimeWithExtensions();
  }
  const key = realPathOrResolved(cwd);
  const trusted = settingsManager.isProjectTrusted();
  const signature = projectResourceSignature(cwd);
  const state = projectModelRuntimeState();
  const cached = state.get(key);
  if (cached
    && cached.agentDir === agentDir
    && cached.expiresAt > Date.now()
    && cached.trusted === trusted
    && cached.signature.settings === signature.settings
    && cached.signature.extensions === signature.extensions) {
    // LRU touch: a hit moves the entry to the newest end.
    state.delete(key);
    state.set(key, cached);
    enforceProjectCacheBound(state);
    return refreshProjectModelRuntime(cached);
  }
  if (cached) state.delete(key);
  const entry = buildProjectModelRuntime(key, cwd, agentDir, settingsManager, trusted, signature);
  state.set(key, entry);
  enforceProjectCacheBound(state);
  return refreshProjectModelRuntime(entry);
}

/** Drop the oldest entries past the bound; the entry just inserted or touched is the newest. */
function enforceProjectCacheBound(state: Map<string, ProjectModelRuntimeEntry>): void {
  while (state.size > MAX_PROJECT_MODEL_RUNTIME_ENTRIES) {
    const oldest = state.keys().next().value;
    if (oldest === undefined) break;
    state.delete(oldest);
  }
}

function buildProjectModelRuntime(
  key: string,
  cwd: string,
  agentDir: string,
  settingsManager: SettingsManager,
  trusted: boolean,
  signature: ProjectResourceSignature,
): ProjectModelRuntimeEntry {
  const entry: ProjectModelRuntimeEntry = {
    agentDir,
    trusted,
    signature,
    queueKey: `${key}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
    runtime: (async () => {
      // The SDK's resource loader imports the project's extensions only once
      // this resolves true, so the per-cwd build stays behind the trust store.
      const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        resourceLoaderOptions: {
          extensionFactories: [llamaCppExtension],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
        ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
      });
      await rememberProviderModels(services.modelRuntime);
      return services.modelRuntime;
    })(),
  };
  entry.runtime.then(
    () => {
      entry.expiresAt = Date.now() + PROJECT_MODEL_RUNTIME_TTL_MS;
    },
    () => {
      // A failed build is not kept: the next caller tries again.
      if (projectModelRuntimeState().get(key) === entry) projectModelRuntimeState().delete(key);
    },
  );
  return entry;
}

/**
 * Refresh a project runtime offline on every call, one at a time per entry,
 * exactly as the shared runtime does: models.json and auth.json edits made
 * after the build must show without rebuilding the extensions.
 */
async function refreshProjectModelRuntime(entry: ProjectModelRuntimeEntry): Promise<ModelRuntime> {
  // Awaited outside the queue, as the shared runtime's is: a build stuck in an
  // extension factory must not hold later calls of this entry's queue.
  const runtime = await entry.runtime;
  // Same seam as the shared runtime: the per-project build reads the broker
  // copies under the sandbox, so they must be current before its refresh.
  await refreshBrokeredFilesFromHost();
  return serializeByKey(PROJECT_REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await runtime.refresh({ allowNetwork: false });
    await rememberProviderModels(runtime);
    return runtime;
  });
}

/** Drop this folder's cached project runtime; the next call rebuilds it. */
export function invalidateProjectModelRuntimeForCwd(cwd: string): void {
  globalThis.__piWebProjectModelRuntimes?.delete(realPathOrResolved(cwd));
}

/**
 * The options pi's TUI passes to `ModelRuntime.login()`. Sign in with ChatGPT
 * (the `openai` provider's OAuth) refuses to start without this installation's
 * device ID; pi creates it on first use and keeps it as `deviceId` in the
 * global settings.json, so the TUI and Pi Web sign in as the same host.
 * `flush()` waits for that first write.
 */
export function createLoginOptions(agentDir = getAgentDir()) {
  const settingsManager = SettingsManager.create(agentDir, agentDir);
  return {
    options: { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
    flush: () => settingsManager.flush(),
  };
}

interface SharedModelRuntime {
  agentDir: string;
  runtime: Promise<ModelRuntime>;
  /** This entry's refresh queue, so a refresh stuck in an extension holds no later entry. */
  queueKey: string;
  /** Infinity while the runtime is being built, so every caller joins that build. */
  expiresAt: number;
}

declare global {
  var __piWebSharedModelRuntime: SharedModelRuntime | undefined;
}

// Pi Web's own plugin changes and reloads invalidate the entry, so the TTL is
// only a backstop for changes made outside Pi Web: `pi install` from a
// terminal, an edited extension file. A build blocks the event loop while it
// imports (13 s with 11 extensions, #1465), so this stays rare; `/reload` applies
// such a change at once.
const SHARED_MODEL_RUNTIME_TTL_MS = 60 * 60_000;
const REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");

/**
 * One extension-loaded runtime per agent dir, shared by the routes that only
 * read it: the provider lists, the Models switches, the logout and API-key
 * provider lookups and MCP Test's provider token (#1226).
 *
 * Building one runs every extension, and the SDK keeps its extension factory
 * cache for one cwd only, so a build at the agent dir after a session's build
 * at its project re-imports every extension and blocks the event loop while
 * it does. Only the extension registrations are reused: each call refreshes
 * the runtime offline, which reads models.json, auth.json and
 * models-store.json again, so auth status is as fresh as a new runtime's.
 * Extensions changed outside Pi Web show once the entry expires; Pi Web's own
 * plugin changes and reloads call `invalidateModelRuntimeWithExtensions()`.
 */
export async function getModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  let entry = globalThis.__piWebSharedModelRuntime;
  if (!entry || entry.agentDir !== agentDir || entry.expiresAt <= Date.now()) {
    entry = buildSharedModelRuntime(agentDir);
    globalThis.__piWebSharedModelRuntime = entry;
  }
  // Awaited outside the queue: a build stuck in an extension factory (the SDK
  // awaits each one with no timeout) would otherwise hold every later call,
  // even after invalidation.
  const shared = await entry.runtime;
  // Re-mint the broker copies first: in a sandboxed worker this refresh is the
  // model-list read, and reading a frozen copy is reading a frozen catalog.
  await refreshBrokeredFilesFromHost();
  // One refresh at a time, each started after its caller asked. When two
  // overlap, the SDK keeps only the later availability pass, and the earlier
  // caller returned the auth status from before both: a key saved a moment
  // ago still read as missing.
  return serializeByKey(REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await shared.refresh({ allowNetwork: false });
    await rememberProviderModels(shared);
    return shared;
  });
}

function buildSharedModelRuntime(agentDir: string): SharedModelRuntime {
  const entry: SharedModelRuntime = {
    agentDir,
    runtime: createModelRuntimeWithExtensions(),
    // A refresh runs extension providers' refreshModels(), which the SDK awaits
    // with no timeout: one stuck there blocks only this entry's queue, and the
    // entry after an invalidation starts its own.
    queueKey: `${agentDir}\0${randomUUID()}`,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  entry.runtime.then(
    () => {
      entry.expiresAt = Date.now() + SHARED_MODEL_RUNTIME_TTL_MS;
    },
    () => {
      // A failed build is not kept: the next caller tries again.
      if (globalThis.__piWebSharedModelRuntime === entry) globalThis.__piWebSharedModelRuntime = undefined;
    },
  );
  return entry;
}

/**
 * Build the shared runtime again on its next use, after the extension set may
 * have changed. Project runtimes are dropped with it: a plugin change or a
 * reload changes project extensions too.
 */
export function invalidateModelRuntimeWithExtensions(): void {
  globalThis.__piWebSharedModelRuntime = undefined;
  globalThis.__piWebProjectModelRuntimes = undefined;
}
