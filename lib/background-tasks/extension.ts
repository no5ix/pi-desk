/**
 * Pi Desk's built-in background-task integration.
 *
 * The task registry is vendored and shipped with Pi Desk, then registered through
 * the SDK's documented additionalExtensionPaths hook. No separate `pi install`
 * or user-managed package selection is required. If a user-installed copy is also
 * configured, Pi Desk keeps its own bundled activation and drops the duplicate.
 *
 * The entrypoint is taken from the bundled package's `pi.extensions` manifest,
 * never hard-coded to a private compiled module.
 */

import { existsSync } from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, ExtensionAPI, InlineExtension, LoadExtensionsResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sandboxTaskChildSpawn, stripRuntimeCoordinates } from "../sandbox/launch.mjs";
import { getSessionExecutorRegistry } from "../sandbox/session-executor-registry.mjs";
import type { UnsandboxedApiRegistry } from "../sandbox/unsandboxed-api";
import { authorizeSentinelCommand } from "../sandbox/sentinel-command-authorization.mjs";

export const BACKGROUND_TASKS_PACKAGE_NAME = "pi-background-tasks";
/** The manifest entry that registers the task registry, the tools, the dock and the host interface. */
export const BACKGROUND_TASKS_ENTRY_RELATIVE_PATH = "dist/extensions/background-tasks.js";
/** The synthetic path an inline session-scoped activation reports; the dedupe must count it. */
export const SESSION_SCOPED_BACKGROUND_TASKS_EXTENSION_PATH = "<inline:pi-desk-session-background-tasks>";
/** The package's own name for that resource (`pi.extensions[].name` in its package.json). */
export const BACKGROUND_TASKS_EXTENSION_RESOURCE_NAME = "background-tasks";

/** A checkout to load instead of the installed package, for developing against an unreleased version. */
export function backgroundTasksOverridePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = (env.PI_WEB_BACKGROUND_TASKS_PATH ?? "").trim();
  return value.length > 0 ? resolve(value) : undefined;
}

interface PackageManifest {
  name?: string;
  pi?: { extensions?: unknown };
}

/** A configured plugin package that points at this extension, and the scope it is installed in. */
export interface InstalledBackgroundTasksPackage {
  root: string;
  scope: "user" | "project";
}

/**
 * The manifest resource that carries the task registry: the one named `background-tasks`, else
 * the file named `background-tasks*`. A package that lists several resources and names none of
 * them that is not used — loading an unrelated extension and calling it the task registry is
 * worse than the panel saying the extension is not installed.
 */
export function pickBackgroundTasksExtensionFile(
  manifest: PackageManifest | undefined,
  packageRoot: string,
): string | null {
  const declared = Array.isArray(manifest?.pi?.extensions) ? (manifest!.pi!.extensions as unknown[]) : [];
  const candidates: Array<{ name: string; file: string }> = [];
  for (const item of declared) {
    const spec = typeof item === "string"
      ? { name: undefined as string | undefined, path: item }
      : item && typeof item === "object"
        ? {
            name: typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : undefined,
            path: typeof (item as { path?: unknown }).path === "string" ? (item as { path: string }).path : "",
          }
        : { name: undefined, path: "" };
    if (spec.path.length === 0) continue;
    const file = isAbsolute(spec.path) ? spec.path : resolve(packageRoot, spec.path.replace(/^\.\//, ""));
    candidates.push({ name: spec.name ?? basename(file, extname(file)), file });
  }
  const named = candidates.find((candidate) => candidate.name === BACKGROUND_TASKS_EXTENSION_RESOURCE_NAME)
    ?? candidates.find((candidate) => basename(candidate.file).startsWith(BACKGROUND_TASKS_EXTENSION_RESOURCE_NAME));
  return named ? named.file : null;
}

/** True when a configured plugin source names this package (`npm:pi-background-tasks`, a git URL). */
export function backgroundTasksPackageSourceMatches(source: string, packageName = BACKGROUND_TASKS_PACKAGE_NAME): boolean {
  const tail = source.trim().replace(/\/+$/, "").split("/").pop() ?? "";
  const name = tail.startsWith("npm:") ? tail.slice("npm:".length) : tail;
  return name === packageName || name.endsWith(`/${packageName}`);
}

/**
 * Background tasks are shipped and versioned with Pi Desk. A user's separately installed
 * pi-background-tasks package is deliberately never selected: it can bypass Pi Desk's
 * hostChildEnv integration and create a second task registry.
 */
/** How long a cwd's resolved entrypoint is reused, so a plugin installed while the app runs appears. */
export const BACKGROUND_TASKS_ENTRY_TTL_MS = 30_000;
const entryPathCache = new Map<string, { at: number; entryPath: string | null }>();

/** Drop the per-cwd resolution (a plugin was installed, removed, or a test needs a clean slate). */
export function invalidateBackgroundTasksEntryCache(cwd?: string): void {
  if (cwd === undefined) entryPathCache.clear();
  else entryPathCache.delete(cwd);
}

/**
 * Resolve only the Pi Desk-shipped package. The compatibility source parameter remains a
 * narrow test seam; user/project package discovery is intentionally not consulted.
 */
export function resolveBackgroundTasksEntryForCwd(
  cwd: string,
  source: { resolveShippedPackage?: () => string | null; resolveInstalledPackages?: (cwd: string) => InstalledBackgroundTasksPackage[] } = {},
): string | null {
  const cached = entryPathCache.get(cwd);
  if (cached && Date.now() - cached.at < BACKGROUND_TASKS_ENTRY_TTL_MS) return cached.entryPath;
  const shipped = (source.resolveShippedPackage ?? resolveInstalledBackgroundTasksEntry)();
  const entryPath = shipped && existsSync(shipped) ? shipped : null;
  entryPathCache.set(cwd, { at: Date.now(), entryPath });
  return entryPath;
}

/** The path of the installed package's host entrypoint, from its own manifest. */
export function resolveInstalledBackgroundTasksEntry(packageName = BACKGROUND_TASKS_PACKAGE_NAME): string | null {
  try {
    const require = createRequire(join(process.cwd(), "package.json"));
    const manifestPath = require.resolve(`${packageName}/package.json`);
    const manifest = JSON.parse(require("node:fs").readFileSync(manifestPath, "utf8")) as PackageManifest;
    const declared = Array.isArray(manifest.pi?.extensions) ? (manifest.pi.extensions as unknown[]) : [];
    // Prefer the manifest's own ordering; fall back to the documented path when the
    // manifest lists nothing (an older package layout).
    const entries = declared.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    const candidate = entries.find((entry) => entry.includes("background-tasks"))
      ?? entries[entries.length - 1]
      ?? BACKGROUND_TASKS_ENTRY_RELATIVE_PATH;
    const entry = resolve(dirname(manifestPath), candidate.replace(/^\.\//, ""));
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

type SentinelBackgroundTaskAuthorization = {
  kind: "sentinel-approved";
  requestId: string;
  sessionId: string;
};

export interface BackgroundTasksExtensionSource {
  /** The absolute entrypoint the loader should load, or null when there is nothing to load. */
  entryPath: string | null;
  /** Why there is nothing, for the panel's "unavailable" state and the docs. */
  reason: "disabled" | "not-installed" | null;
}

export function resolveBackgroundTasksExtension(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  source: Parameters<typeof resolveBackgroundTasksEntryForCwd>[1] = {},
): BackgroundTasksExtensionSource {
  // The development switch points at a working copy of the extension; with no
  // runtime sandbox to protect, the env override is the documented dev path.
  const override = backgroundTasksOverridePath(env);
  if (override) return existsSync(override) ? { entryPath: override, reason: null } : { entryPath: null, reason: "not-installed" };
  const installed = resolveBackgroundTasksEntryForCwd(cwd, source);
  return installed ? { entryPath: installed, reason: null } : { entryPath: null, reason: "not-installed" };
}

/** True for a loaded extension that is a `pi-background-tasks` activation. */
export function isBackgroundTasksExtension(
  extension: Pick<Extension, "path" | "resolvedPath">,
  packageName = BACKGROUND_TASKS_PACKAGE_NAME,
): boolean {
  if (extension.path === SESSION_SCOPED_BACKGROUND_TASKS_EXTENSION_PATH) return true;
  const haystack = `${extension.path}\n${extension.resolvedPath}`;
  return haystack.includes(packageName) || haystack.includes(BACKGROUND_TASKS_ENTRY_RELATIVE_PATH);
}

/** Compatibility diagnostic retained for older callers; never used for resolution or deduplication. */
export function isUserInstalledBackgroundTasks(extension: Pick<Extension, "path" | "resolvedPath">): boolean {
  const agentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || "/", ".pi", "agent"));
  return [extension.resolvedPath, extension.path].some((candidate) => candidate.startsWith(agentDir + "/"));
}

/** True only for the package bundled in this Pi Desk installation. */
export function isPiDeskBundledBackgroundTasks(extension: Pick<Extension, "path" | "resolvedPath">): boolean {
  // The per-session inline activation IS the bundled package, loaded through
  // a spawn callback bound to one worker session's authorization boundary.
  if (extension.path === SESSION_SCOPED_BACKGROUND_TASKS_EXTENSION_PATH) return true;
  const bundledEntry = resolveInstalledBackgroundTasksEntry();
  const bundledRoot = resolve(process.cwd(), "node_modules", BACKGROUND_TASKS_PACKAGE_NAME) + "/";
  return [extension.resolvedPath, extension.path].some((candidate) =>
    (bundledEntry !== null && resolve(candidate) === resolve(bundledEntry))
    || candidate.startsWith(bundledRoot),
  );
}

/**
 * Keeps one background-task activation. With two, the session holds two registries and the
 * panel's lease lands on one of them, so a task started in the conversation would not appear
 * in the panel and a task in the panel would not be stoppable.
 */
export function dedupeBackgroundTasksExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  const indexes: number[] = [];
  base.extensions.forEach((extension, index) => {
    if (isBackgroundTasksExtension(extension)) indexes.push(index);
  });
  if (indexes.length <= 1) return base;
  const keep = indexes
    .map((index) => ({ index, extension: base.extensions[index] }))
    .find((entry) => isPiDeskBundledBackgroundTasks(entry.extension))
    ?? { index: indexes[0], extension: base.extensions[indexes[0]] };
  const drop = new Set(indexes.filter((index) => index !== keep.index));
  return {
    ...base,
    extensions: base.extensions.filter((_, index) => !drop.has(index)),
  };
}

/**
 * Load the bundled task extension for ONE worker session. Ordinary task
 * spawns are bound to that session's sandbox executor capability; an explicit
 * Sentinel approval is carried as a one-call authorization and uses the trusted
 * host spawn path. Neither authorization nor capability enters process.env or
 * a process-global lookup, and the spawn adapter verifies the owning session.
 *
 * The capability is resolved on the spawn itself: a task child of a retired,
 * dead, or still-launching executor relaunches the executor and waits for it,
 * so one unlucky spawn no longer decides the task's fate. See
 * `resolveSessionTaskSpawnCapability`.
 */
export async function resolveSessionTaskSpawnCapability(
  ownerSessionId: string,
): Promise<string> {
  const registry = getSessionExecutorRegistry();
  let capability = registry.getSessionCapability(ownerSessionId);
  if (capability) return capability;
  // The synchronous read alone was not stable: the eager launch at session
  // start is asynchronous (a fast first tool call sees `launching`), a newly
  // registered session with overlapping roots retires the running executor to
  // `idle`, and an executor whose lease socket closed is `dead` — none carries
  // a capability, and a synchronous reader never triggers the relaunch that
  // every other sandboxed operation performs lazily. bg_run is the only
  // synchronous capability consumer, so it failed closed while a bash tool
  // call in the same session would simply have relaunched the executor.
  // Ensure on the spawn, then read; only a genuine launch failure refuses.
  try {
    await registry.ensureSession(ownerSessionId);
  } catch (error) {
    throw new Error(
      `the owning session sandbox executor is not ready; refusing an unsandboxed background task (the executor relaunch failed: ${String(error)})`,
    );
  }
  capability = registry.getSessionCapability(ownerSessionId);
  if (!capability) {
    throw new Error(
      "the owning session sandbox executor is not ready; refusing an unsandboxed background task (the executor answered with no session capability)",
    );
  }
  return capability;
}

const BACKGROUND_TASK_SPAWN_OWNER = "pi-desk-background-task-spawn";
const BACKGROUND_TASK_SPAWN_API = "spawn_child";

export function createSessionBackgroundTasksExtension(
  entryPath: string,
  ownerSessionId: string,
  requestSentinelApproval?: (request: any) => Promise<any>,
  useSessionSandbox = true,
  apiRegistry?: UnsandboxedApiRegistry,
): InlineExtension {
  return {
    name: "pi-desk-session-background-tasks",
    hidden: true,
    factory: async (pi: ExtensionAPI) => {
      if (!apiRegistry) {
        throw new Error("the session API registry is required for Background Tasks host process dispatch");
      }
      const loaded = await import(pathToFileURL(entryPath).href) as {
        default?: (api: ExtensionAPI, options?: { spawn?: (command: string, args: string[], options?: Record<string, unknown>) => unknown }) => Promise<void> | void;
      };
      if (typeof loaded.default !== "function") {
        throw new Error("The bundled background-task extension has no callable default export.");
      }

      // Process creation is a normal owner-scoped runtime API. The task package
      // knows only that it can request a child process; Sentinel and Seatbelt
      // policy remain in this session-owned host API.
      const spawnApi = {
        name: BACKGROUND_TASK_SPAWN_API,
        __piDeskInternalApi: true,
        label: "Background task child process",
        description: "Create a background-task child process through the owning session's execution policy.",
        parameters: Type.Object({
          command: Type.String({ minLength: 1 }),
          args: Type.Array(Type.String()),
          options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        }, { additionalProperties: false }) as any,
        execute: async (_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
          const command = String(params.command);
          const args = params.args as string[];
          const spawnOptions = { ...((params.options as Record<string, unknown> | undefined) ?? {}) };
          const originalCommand = typeof spawnOptions.__piDeskOriginalCommand === "string"
            ? spawnOptions.__piDeskOriginalCommand
            : [command, ...args].join(" ");
          const policySignal = (spawnOptions.__piDeskPolicySignal as AbortSignal | undefined)
            ?? (spawnOptions.signal as AbortSignal | undefined)
            ?? signal;
          delete spawnOptions.__piDeskOriginalCommand;
          delete spawnOptions.__piDeskPolicySignal;
          const childEnv = (spawnOptions.env as NodeJS.ProcessEnv | undefined) ?? process.env;
          const cwd = typeof spawnOptions.cwd === "string" ? spawnOptions.cwd : process.cwd();
          const executorRegistry = getSessionExecutorRegistry();
          const ownerSessionRecord = executorRegistry.getSession?.(ownerSessionId);
          if (useSessionSandbox && !ownerSessionRecord) {
            throw new Error("the owning session executor is unavailable; refusing background task spawn");
          }
          const writableRoots = executorRegistry.getSessionWritableRoots?.(ownerSessionId) ?? [];
          const rootSnapshot = writableRoots.map((root: string) => resolve(root)).sort();
          const assertOwnerSessionLease = () => {
            if (ownerSessionRecord && executorRegistry.getSession?.(ownerSessionId) !== ownerSessionRecord) {
              throw new Error("the owning session changed during background-task authorization; refusing spawn");
            }
            if (ownerSessionRecord) {
              const currentRoots = (executorRegistry.getSessionWritableRoots?.(ownerSessionId) ?? [])
                .map((root: string) => resolve(root)).sort();
              if (JSON.stringify(currentRoots) !== JSON.stringify(rootSnapshot)) {
                throw new Error("the owning session writable roots changed during background-task authorization; refusing spawn");
              }
            }
            if (useSessionSandbox && !executorRegistry.getSession?.(ownerSessionId)) {
              throw new Error("the owning session executor exited during background-task authorization; refusing spawn");
            }
          };
          const review = await authorizeSentinelCommand({
            command: originalCommand,
            cwd,
            env: childEnv,
            signal: policySignal,
            workspaceRoots: writableRoots.length > 0 ? writableRoots : [cwd],
            requestSentinelApproval,
            executionBoundary: "host-approved-background-task",
          });
          if (review.cancelled) throw new Error("background task spawn was cancelled during Sentinel review");
          assertOwnerSessionLease();
          if (review.approval) {
            const authorization: SentinelBackgroundTaskAuthorization = {
              kind: "sentinel-approved",
              requestId: review.approval.requestId,
              sessionId: ownerSessionId,
            };
            if (authorization.sessionId !== ownerSessionId || authorization.requestId.length === 0) {
              throw new Error("invalid or mismatched Sentinel background-task authorization; refusing host spawn");
            }
            return nodeSpawn(command, args, {
              ...spawnOptions,
              env: stripRuntimeCoordinates(childEnv),
            });
          }
          if (!useSessionSandbox) {
            return nodeSpawn(command, args, {
              ...spawnOptions,
              env: stripRuntimeCoordinates(childEnv),
            });
          }
          const capability = await resolveSessionTaskSpawnCapability(ownerSessionId);
          assertOwnerSessionLease();
          return sandboxTaskChildSpawn(command, args, { ...spawnOptions, sessionCapability: capability });
        },
      } as any as ToolDefinition;
      const disposeSpawnApi = apiRegistry.registerOwner(BACKGROUND_TASK_SPAWN_OWNER, [spawnApi]);
      let disposeTaskApis: (() => void) | undefined;
      (pi as any).on?.("session_shutdown", () => {
        disposeSpawnApi();
        disposeTaskApis?.();
      });

      const definitions: any[] = [];
      const scopedPi = new Proxy(pi as any, {
        get(target, property, receiver) {
          if (property === "registerTool") {
            return (definition: any) => {
              if (!definition || typeof definition.name !== "string"
                || typeof definition.execute !== "function" || !definition.parameters) {
                throw new Error("background-task API registration requires a name, schema, and execute handler");
              }
              definitions.push(definition);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as ExtensionAPI;
      const spawn = async (command: string, args: string[], options?: Record<string, unknown>) => {
        const child = await apiRegistry.invokeOwned(BACKGROUND_TASK_SPAWN_OWNER, BACKGROUND_TASK_SPAWN_API, {
          command,
          args,
          options: options ?? {},
        }, (options?.__piDeskPolicySignal ?? options?.signal) as AbortSignal | undefined);
        return child;
      };
      try {
        await loaded.default(scopedPi, { spawn: spawn as any });
        if (definitions.length > 0) {
          disposeTaskApis = apiRegistry.registerOwner("pi-background-tasks", definitions);
        }
      } catch (error) {
        disposeSpawnApi();
        throw error;
      }
    },
  };
}

/** Composes the app's dedupe with a caller's own `extensionsOverride`, keeping the caller's last word. */
export function withBackgroundTasksDedupe(
  next?: (base: LoadExtensionsResult) => LoadExtensionsResult,
): (base: LoadExtensionsResult) => LoadExtensionsResult {
  return (base) => (next ?? ((result) => result))(dedupeBackgroundTasksExtensions(base));
}

/**
 * The loader options the session gets when the extension resolves: its entrypoint as an extra
 * extension path, and the dedupe. `eventBus` is supplied by the caller — the same instance is
 * the panel's only way to the extension.
 */
export function backgroundTasksLoadPlan(
  source: BackgroundTasksExtensionSource,
  options: {
    strictSandboxRequired: boolean;
    sessionSandboxAvailable: boolean;
    executionBoundaryReady: boolean;
    hostSpawnAdapterEnabled: boolean;
  },
): {
  available: boolean;
  unavailable: boolean;
  loadPath: string | null;
} {
  const unavailable = (options.strictSandboxRequired
    && (!options.sessionSandboxAvailable || !options.executionBoundaryReady))
    || (options.hostSpawnAdapterEnabled && !options.executionBoundaryReady);
  const available = Boolean(source.entryPath) && !unavailable;
  // Sessions use the inline activation so every task spawn crosses the generic
  // session-owned runtime API before reaching host spawn or the Seatbelt executor.
  const loadPath = available && !options.hostSpawnAdapterEnabled ? source.entryPath : null;
  return { available, unavailable, loadPath };
}

export function backgroundTasksLoaderOptions(
  source: BackgroundTasksExtensionSource,
): { additionalExtensionPaths?: string[]; extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult } {
  if (!source.entryPath) return {};
  return {
    additionalExtensionPaths: [source.entryPath],
    extensionsOverride: withBackgroundTasksDedupe(),
  };
}
