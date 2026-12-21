import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { getPiDeskConfigPath, readPiDeskConfigSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";
import { mergeStoredLiteralApiKeys, redactModelsJson } from "./models-config-redaction.ts";
import { stripJsonComments } from "./jsonc";
import { invalidateModelsCache } from "./models-cache";
import { isRecord } from "./is-record.ts";
import { errorMessage } from "./errors.ts";

const MODEL_COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

function normalizeModelCost(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const providedKeys = MODEL_COST_KEYS.filter((key) => value[key] !== undefined);
  if (providedKeys.length === 0) return undefined;
  if (providedKeys.some((key) => (
    typeof value[key] !== "number" || !Number.isFinite(value[key])
  ))) return undefined;

  return Object.fromEntries([
    ...Object.entries(value),
    ...MODEL_COST_KEYS.map((key) => [key, value[key] ?? 0]),
  ]);
}

/** Complete partial cost groups with zero; omit a cost group only when it is empty. */
export function normalizeModelsConfigCosts(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = structuredClone(data);
  if (!isRecord(normalized.providers)) return normalized;

  for (const provider of Object.values(normalized.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || !("cost" in model)) continue;
      const cost = normalizeModelCost(model.cost);
      if (cost) model.cost = cost;
      else delete model.cost;
    }
  }
  return normalized;
}

function sanitizeModelsConfig(data: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(data.providers)) return data;

  const providers = Object.fromEntries(Object.entries(data.providers).map(([providerId, provider]) => {
    if (!isRecord(provider) || !Array.isArray(provider.models)) return [providerId, provider];
    const models = provider.models.filter((model) => (
      !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0
    ));
    return [providerId, { ...provider, models }];
  }));

  return { ...data, providers };
}

export function getModelsConfigPath(): string {
  return join(getAgentDir(), "models.json");
}

/** models.json exists but its contents cannot be used, so it must not be replaced. */
export class ModelsConfigReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelsConfigReadError";
  }
}

/**
 * Reads models.json with the same leniency as pi's loader (BOM, `//` comments,
 * trailing commas). `stripJsonComments` also drops block comments, which pi
 * rejects, and returns pi's own result for every file pi accepts. A file pi
 * accepts must never read as empty here: the panel saves its whole draft, so
 * an empty read would delete every provider on the next save. Unusable
 * contents throw instead.
 */
function writeModelsProjection(data: Record<string, unknown>, modelsPath: string): void {
  const dir = dirname(modelsPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  let writePath = modelsPath;
  if (lstatSync(modelsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try { writePath = realpathSync(modelsPath); }
    catch { throw new ModelsConfigReadError(`Failed to write ${modelsPath}: dangling symbolic link`); }
  }
  writePrivateFileAtomicSync(writePath, JSON.stringify(data, null, 2));
}

export function readModelsConfig(modelsPath?: string): Record<string, unknown> {
  const canonical = modelsPath === undefined;
  let path: string;
  if (canonical) {
    const canonicalPath = getModelsConfigPath();
    const configPath = getPiDeskConfigPath();
    const centralConfig = readPiDeskConfigSync();
    if (isRecord(centralConfig.models)) {
      // The canonical Pi-desk file owns literal provider credentials. Redact only
      // the view used by callers that do not need credentials; never rewrite the
      // canonical file with that redacted view.
      const centralModels = redactModelsJson(centralConfig.models);
      const centralProviders = (centralConfig.models.providers ?? {}) as Record<string, Record<string, unknown>>;
      if (!existsSync(canonicalPath)) {
        writeModelsProjection(centralConfig.models, canonicalPath);
        invalidateModelsCache();
        return centralConfig.models;
      }

      const projection = readModelsConfig(canonicalPath);
      const safeProjection = redactModelsJson(projection);
      if (JSON.stringify(safeProjection) !== JSON.stringify(centralModels)) {
        const centralMtime = existsSync(configPath) ? statSync(configPath).mtimeMs : 0;
        const projectionMtime = statSync(canonicalPath).mtimeMs;
        if (projectionMtime > centralMtime) {
          // Pi CLI may edit its native projection directly. Import the catalog change
          // while retaining literal provider credentials in the canonical Pi-desk file.
          const providers = mergeStoredLiteralApiKeys(
            (safeProjection.providers ?? {}) as Record<string, Record<string, unknown>>,
            { ...(centralProviders ?? {}), ...((projection.providers ?? {}) as Record<string, Record<string, unknown>>) },
          );
          const imported = { ...safeProjection, providers };
          updatePiDeskConfigSync((config) => { config.models = imported; });
          return imported;
        }
        // Pi-desk's canonical file was edited more recently. Preserve its provider
        // credentials while rebuilding Pi's native projection.
        const providers = mergeStoredLiteralApiKeys(
          (centralModels.providers ?? {}) as Record<string, Record<string, unknown>>,
          { ...((projection.providers ?? {}) as Record<string, Record<string, unknown>>), ...centralProviders },
        );
        writeModelsProjection({ ...centralModels, providers }, canonicalPath);
        invalidateModelsCache();
        return { ...centralModels, providers };
      }
      return {
        ...centralModels,
        providers: mergeStoredLiteralApiKeys(
          (centralModels.providers ?? {}) as Record<string, Record<string, unknown>>,
          { ...((projection.providers ?? {}) as Record<string, Record<string, unknown>>), ...centralProviders },
        ),
      };
    }
    path = canonicalPath;
  } else {
    path = modelsPath;
  }
  if (!existsSync(path)) return { providers: {} };
  let parsed: unknown;
  try {
    const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    if (!content.trim()) return { providers: {} };
    parsed = JSON.parse(stripJsonComments(content));
  } catch (error) {
    throw new ModelsConfigReadError(`Failed to read ${modelsPath}: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) throw new ModelsConfigReadError(`Failed to read ${modelsPath}: expected a JSON object`);
  if (canonical) {
    // Import the complete native Pi file, including literal local-provider keys.
    updatePiDeskConfigSync((config) => { config.models = parsed as Record<string, unknown>; });
  }
  return parsed;
}
export function writeModelsConfig(data: Record<string, unknown>, modelsPath?: string): void {
  let normalized = normalizeModelsConfigCosts(sanitizeModelsConfig(data));
  const canonical = modelsPath === undefined;
  modelsPath ??= getModelsConfigPath();
  if (!canonical) readModelsConfig(modelsPath);
  if (canonical) {
    const existing = readPiDeskConfigSync().models;
    if (isRecord(existing) && isRecord(existing.providers) && isRecord(normalized.providers)) {
      normalized = {
        ...normalized,
        providers: mergeStoredLiteralApiKeys(
          normalized.providers as Record<string, Record<string, unknown>>,
          existing.providers as Record<string, Record<string, unknown>>,
        ),
      };
    }
  }
  // Pi's native models.json is a projection of the canonical catalog. Literal
  // provider keys are retained in both files; client-facing reads remain redacted.
  writeModelsProjection(normalized, modelsPath);
  if (canonical) updatePiDeskConfigSync((config) => { config.models = normalized; });
  invalidateModelsCache();
}
