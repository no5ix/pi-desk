/**
 * Plugin sandbox identity, defaults, execution-plan partitioning and
 * SettingsManager filtering shared by the web process, the Pi runtime and
 * the per-session extension worker.
 *
 * Identity scheme (one canonical form everywhere):
 *   pkg:global:<source>   / pkg:project:<source>
 *       A package entry from Pi settings.json. <source> is the PackageSource
 *       string exactly as configured (npm:..., git:... / https://..., or a
 *       local path). Scope is part of the identity: the same source installed
 *       globally and in a project is two plugins.
 *   file:global:<rel>     / file:project:<rel>
 *       A standalone extension file. <rel> is the path relative to the
 *       agent dir (global) or the project's .pi directory (project), using
 *       forward slashes. Covers settings-listed extensions and
 *       auto-discovered files under extensions/.
 *
 * Default: a plugin with no explicit entry in pi-desk-conf.json
 * plugins.sandboxed is Sandboxed = ON (secure default). Only an explicit
 * false opts a plugin into runtime execution.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export function pluginIdentityForPackage(source, scope) {
  if (typeof source !== "string" || !source || (scope !== "global" && scope !== "project")) return null;
  return "pkg:" + scope + ":" + source;
}

export function pluginIdentityForFile(scope, relativePath) {
  if ((scope !== "global" && scope !== "project") || typeof relativePath !== "string" || !relativePath) return null;
  const rel = relativePath.split(sep).join("/");
  if (rel.startsWith("/") || rel.split("/").includes("..")) return null;
  return "file:" + scope + ":" + rel;
}

export function parsePluginIdentity(identity) {
  if (typeof identity !== "string" || !identity || identity.length > 512 || identity.includes("\0")) return null;
  const parts = identity.split(":");
  if (parts.length < 3) return null;
  const [kind, scope, ...rest] = parts;
  if ((kind !== "pkg" && kind !== "file") || (scope !== "global" && scope !== "project")) return null;
  const remainder = rest.join(":");
  if (!remainder) return null;
  if (kind === "file") {
    if (remainder.startsWith("/") || remainder.split("/").includes("..")) return null;
    if (!/\.(?:ts|js|mts|mjs)$/i.test(remainder)) return null;
  }
  return { kind, scope, remainder };
}

export function isValidPluginIdentity(identity) { return parsePluginIdentity(identity) !== null; }

export function readSandboxedMap(config) {
  const map = new Map();
  const section = config?.plugins?.sandboxed;
  if (section && typeof section === "object" && !Array.isArray(section)) {
    for (const [key, value] of Object.entries(section)) {
      if (typeof value === "boolean" && parsePluginIdentity(key)) map.set(key, value);
    }
  }
  return map;
}

export function isPluginSandboxed(config, identity) {
  if (!parsePluginIdentity(identity)) return true;
  return readSandboxedMap(config).get(identity) !== false;
}

export function applySandboxedUpdate(config, identity, sandboxed) {
  if (!parsePluginIdentity(identity)) throw new Error("invalid plugin identity: " + String(identity));
  if (typeof sandboxed !== "boolean") throw new Error("sandboxed must be a boolean");
  if (!config.plugins || typeof config.plugins !== "object" || Array.isArray(config.plugins)) config.plugins = {};
  if (!config.plugins.sandboxed || typeof config.plugins.sandboxed !== "object" || Array.isArray(config.plugins.sandboxed)) config.plugins.sandboxed = {};
  config.plugins.sandboxed[identity] = sandboxed;
  return config;
}

export function fileIdentityForSettingsEntry(entry, scope, baseDir) {
  if (typeof entry !== "string" || !entry || entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-")) return null;
  const abs = resolve(baseDir, entry);
  const rel = relative(baseDir, abs);
  if (!rel || rel.startsWith("..") || rel === "..") return null;
  return pluginIdentityForFile(scope, rel);
}

function packageSourceOf(entry) {
  return typeof entry === "string" ? entry : typeof entry?.source === "string" ? entry.source : null;
}

function isPackageDisabled(entry) {
  if (typeof entry === "string") return false;
  return Array.isArray(entry.extensions) && entry.extensions.length === 0
    && Array.isArray(entry.skills) && entry.skills.length === 0
    && Array.isArray(entry.prompts) && entry.prompts.length === 0
    && Array.isArray(entry.themes) && entry.themes.length === 0;
}

/** Build the per-session plugin execution plan. Disabled packages are excluded. */
export function buildPluginExecutionPlan(input) {
  const sandboxedMap = input.sandboxedMap instanceof Map ? input.sandboxedMap : readSandboxedMap(input.config);
  const plan = { runtime: [], sandboxed: [], disabled: [], autoDiscovered: [] };
  const decide = (identity, entry) => {
    if (sandboxedMap.get(identity) === false) plan.runtime.push(entry); else plan.sandboxed.push(entry);
  };
  for (const scope of ["global", "project"]) {
    for (const entry of input.packages?.[scope] ?? []) {
      const source = packageSourceOf(entry);
      if (!source) continue;
      const identity = pluginIdentityForPackage(source, scope);
      if (!identity) continue;
      const record = { identity, kind: "pkg", scope, source, entry };
      if (isPackageDisabled(entry)) plan.disabled.push(record); else decide(identity, record);
    }
    const baseDir = scope === "global" ? input.agentDir : join(input.cwd, ".pi");
    for (const entry of input.extensions?.[scope] ?? []) {
      const identity = fileIdentityForSettingsEntry(entry, scope, baseDir);
      if (!identity) continue;
      decide(identity, { identity, kind: "file", scope, source: entry, entry });
    }
  }
  for (const found of input.autoDiscovered ?? []) {
    if (!found?.identity) continue;
    plan.autoDiscovered.push(found);
    if (sandboxedMap.get(found.identity) === false) plan.runtime.push({ ...found, entry: found.path });
    else plan.sandboxed.push({ ...found, entry: found.path });
  }
  return plan;
}

export function scanAutoDiscoveredExtensions({ agentDir, cwd, projectTrusted = true } = {}) {
  const found = [];
  const visit = (dir, scope, baseDir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      let isDir = entry.isDirectory(); let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try { const st = statSync(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
      }
      if (isFile && /\.(?:ts|js|mts|mjs)$/i.test(entry.name)) {
        const rel = relative(baseDir, full);
        const identity = pluginIdentityForFile(scope, rel);
        if (identity) found.push({ identity, kind: "file", scope, path: full, relativePath: rel.split(sep).join("/") });
      } else if (isDir) visit(full, scope, baseDir);
    }
  };
  if (agentDir) visit(join(agentDir, "extensions"), "global", agentDir);
  if (projectTrusted && cwd) visit(join(cwd, ".pi", "extensions"), "project", join(cwd, ".pi"));
  return found;
}

function filterPackageList(list, scope, mode, sandboxedIds) {
  if (!Array.isArray(list)) return list;
  return list.filter((entry) => {
    const source = packageSourceOf(entry);
    if (!source) return true;
    const sandboxed = sandboxedIds.has(pluginIdentityForPackage(source, scope));
    return mode === "runtime" ? !sandboxed : sandboxed;
  });
}

function filterExtensionList(list, scope, baseDir, mode, sandboxedIds, autoDiscovered) {
  if (!Array.isArray(list)) return list;
  const kept = list.filter((entry) => {
    if (typeof entry !== "string" || entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-")) return true;
    const identity = fileIdentityForSettingsEntry(entry, scope, baseDir);
    if (!identity) return true;
    const sandboxed = sandboxedIds.has(identity);
    return mode === "runtime" ? !sandboxed : sandboxed;
  });
  const excluded = (autoDiscovered ?? [])
    .filter((found) => found.scope === scope)
    .filter((found) => {
      const sandboxed = sandboxedIds.has(found.identity);
      return mode === "runtime" ? sandboxed : !sandboxed;
    });
  for (const found of excluded) {
    const pattern = "-" + found.relativePath;
    if (!kept.includes(pattern)) kept.push(pattern);
  }
  return kept;
}

/** Transform one Settings object for a partition view. Only packages/extensions change. */
export function filterSettingsForPartition(settings, { mode, scope, baseDir, sandboxedIds, autoDiscovered } = {}) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return settings;
  const ids = sandboxedIds instanceof Set ? sandboxedIds : new Set(sandboxedIds ?? []);
  const next = { ...settings };
  if (Array.isArray(settings.packages)) next.packages = filterPackageList(settings.packages, scope, mode, ids);
  if (Array.isArray(settings.extensions)) next.extensions = filterExtensionList(settings.extensions, scope, baseDir, mode, ids, autoDiscovered);
  return next;
}

/** Bounded source scan: does this entry point register a model provider? */
export function entryRegistersProvider(filePath) {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    const text = readFileSync(filePath, "utf8").slice(0, 1_000_000);
    return /\.registerProvider\s*\(|registerProvider\s*:/.test(text);
  } catch { return false; }
}

export function sandboxedIdsFromPlan(plan) {
  return new Set((plan?.sandboxed ?? []).map((entry) => entry.identity));
}
