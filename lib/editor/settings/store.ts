/**
 * Where the Editor settings live, and how a value is found.
 *
 * The record is one JSON object in localStorage, in the shape every other Pi Desk
 * preference uses (see `lib/app-prefs.ts`): the stored text is parsed, the Pi Desk
 * defaults fill in what is absent, and any id the installed Monaco does not have
 * is dropped on the way in.
 *
 * Three layers, most specific wins:
 *
 *     files."*.md"   →   [typescript]   →   global   →   Pi Desk defaults
 *     (a glob)          (a language)      (every editor)
 *
 * `global` is what every editor gets; `[typescript]` is the language tab;
 * `files."*.md"` is the Files tab. A layer stores only what the user changed, and
 * removing a key from a layer is what "Inherit" means.
 *
 * A language layer is a Pi Desk rule, not a Monaco one: the app resolves the
 * layers itself (see `effectiveValue`) and hands Monaco one flat option object per
 * editor. Monaco has no per-language option store, so this is the only way a
 * per-language setting can mean anything. A language layer does not inherit from
 * another language: a language that sets nothing follows the global layer, as it
 * does in VS Code.
 *
 * The JSON form is the same record written the way VS Code's `settings.json`
 * writes it, so a reader who knows that file can read this one.
 */

import { APP_PREF_KEYS, getPref, setPref } from "../../app-prefs.ts";
import {
  EDITOR_SETTINGS,
  EDITOR_SETTING_BY_ID,
  editorDefaultsRecord,
  isEditorSettingId,
  monacoKeyOf,
  monacoOptionsOf,
  normalizeValue,
  type EditorSettingValue,
} from "./catalog.ts";

/** Bumped when the stored shape changes. */
export const EDITOR_SETTINGS_VERSION = 1;

/** One layer's values: setting id → value. */
export type EditorValues = Record<string, EditorSettingValue>;

export interface EditorSettingsFile {
  version: number;
  /** Every editor on this machine. */
  global: EditorValues;
  /** Keyed by Monaco's language id, e.g. `typescript`. */
  language: Record<string, EditorValues>;
  /** Keyed by a file glob, e.g. `*.md`. */
  files: Record<string, EditorValues>;
}

export type EditorLayerKind = "global" | "language" | "files";

/** An editor being configured: what to resolve the layers against. */
export interface EditorScope {
  languageId?: string | null;
  /** The path or file name the buffer is showing, if it has one. */
  fileName?: string | null;
}

export const EMPTY_SETTINGS_FILE: EditorSettingsFile = { version: EDITOR_SETTINGS_VERSION, global: {}, language: {}, files: {} };

// ---------------------------------------------------------------------------
// Reading and writing the record
// ---------------------------------------------------------------------------

function cleanLayer(raw: unknown): EditorValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const layer: EditorValues = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isEditorSettingId(id)) continue;
    const setting = EDITOR_SETTING_BY_ID.get(id)!;
    layer[id] = normalizeValue(setting, value);
  }
  return layer;
}

function cleanNamedLayers(raw: unknown): Record<string, EditorValues> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, EditorValues> = {};
  for (const [name, layer] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(name).trim();
    if (!key) continue;
    const cleaned = cleanLayer(layer);
    if (Object.keys(cleaned).length > 0) out[key] = cleaned;
  }
  return out;
}

/** The stored record, with unknown ids dropped. Never throws. */
export function parseEditorSettings(text: string | null | undefined): EditorSettingsFile {
  if (!text) return { ...EMPTY_SETTINGS_FILE, global: {}, language: {}, files: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...EMPTY_SETTINGS_FILE, global: {}, language: {}, files: {} };
  }
  const file = (parsed ?? {}) as Record<string, unknown>;
  return {
    version: typeof file.version === "number" ? file.version : EDITOR_SETTINGS_VERSION,
    global: cleanLayer(file.global),
    language: cleanNamedLayers(file.language),
    files: cleanNamedLayers(file.files),
  };
}

/** The record from localStorage. */
export function readEditorSettings(): EditorSettingsFile {
  return parseEditorSettings(getPref(APP_PREF_KEYS.editorSettings));
}

export function writeEditorSettings(file: EditorSettingsFile): void {
  setPref(APP_PREF_KEYS.editorSettings, JSON.stringify({ ...file, version: EDITOR_SETTINGS_VERSION }));
  notifyEditorSettingsChanged();
}

// ---------------------------------------------------------------------------
// Layer edits (pure: they return a new record, so a caller can compose and write once)
// ---------------------------------------------------------------------------

function layerOf(file: EditorSettingsFile, kind: EditorLayerKind, name: string | null): EditorValues | null {
  if (kind === "global") return file.global;
  if (kind === "language") return name ? file.language[name] ?? null : null;
  return name ? file.files[name] ?? null : null;
}

/** Set one value in one layer. A layer that gains its first key is created. */
export function withValue(file: EditorSettingsFile, kind: EditorLayerKind, name: string | null, id: string, value: EditorSettingValue): EditorSettingsFile {
  const setting = EDITOR_SETTING_BY_ID.get(id);
  if (!setting) return file;
  const next: EditorSettingsFile = { ...file, global: { ...file.global }, language: { ...file.language }, files: { ...file.files } };
  if (kind === "global") {
    next.global[id] = normalizeValue(setting, value);
    return next;
  }
  if (!name) return file;
  const bucket = kind === "language" ? next.language : next.files;
  bucket[name] = { ...(bucket[name] ?? {}), [id]: normalizeValue(setting, value) };
  return next;
}

/**
 * Remove a value from a layer, so the editor falls back to the layer beneath it.
 * An empty layer is dropped, not left as `{}`.
 */
export function withoutValue(file: EditorSettingsFile, kind: EditorLayerKind, name: string | null, id: string): EditorSettingsFile {
  const next: EditorSettingsFile = { ...file, global: { ...file.global }, language: { ...file.language }, files: { ...file.files } };
  if (kind === "global") {
    delete next.global[id];
    return next;
  }
  if (!name) return file;
  const bucket = kind === "language" ? next.language : next.files;
  const layer = { ...(bucket[name] ?? {}) };
  delete layer[id];
  if (Object.keys(layer).length === 0) delete bucket[name];
  else bucket[name] = layer;
  return next;
}

/** Move a language layer's values onto another language, then drop the source. */
export function withLanguageRenamed(file: EditorSettingsFile, from: string, to: string): EditorSettingsFile {
  if (!from || !to || from === to) return file;
  const language = { ...file.language };
  const moved = language[from];
  delete language[from];
  language[to] = { ...(language[to] ?? {}), ...(moved ?? {}) };
  if (Object.keys(language[to]!).length === 0) delete language[to];
  return { ...file, language };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * A file glob, as a matcher. `*` is one path segment, `**` is any number of them,
 * `?` is one character, `{a,b}` is a choice. A pattern with no `/` is tried
 * against the file name as well as the path, which is what makes `*.md` do what a
 * reader expects of it.
 */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern.trim();
  let out = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === "*") {
      const next = source[index + 1];
      if (next === "*") {
        index += 1;
        const after = source[index + 1];
        if (after === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    if (char === "{") {
      const end = source.indexOf("}", index);
      if (end > index) {
        const choices = source.slice(index + 1, end).split(",").map((choice) => choice.trim());
        out += `(?:${choices.map((choice) => escapeRegExp(choice)).join("|")})`;
        index = end;
        continue;
      }
    }
    out += escapeRegExp(char);
  }
  return new RegExp(`^${out}$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Does a glob name this file? */
export function globMatches(glob: string, fileName: string | null | undefined): boolean {
  if (!fileName) return false;
  const path = String(fileName).replace(/\\/g, "/");
  const pattern = glob.trim();
  if (!pattern) return false;
  const expression = globToRegExp(pattern);
  if (expression.test(path)) return true;
  if (!pattern.includes("/")) {
    const base = path.split("/").pop() ?? path;
    if (expression.test(base)) return true;
    // `src` names a folder, and VS Code's `{**/*,...}`-style globs often end up as
    // a bare folder name; a trailing slash makes the intent explicit.
    if (expression.test(`${base}/`)) return true;
  }
  return false;
}

export interface EffectiveValue {
  value: EditorSettingValue | null;
  /** The layer the value came from, or `null` when nothing set it. */
  layer: EditorLayerKind | null;
  /** A language layer is named by the language; a files layer by its glob. */
  layerName: string | null;
  /** The value a fresh install has, for the "default" hint. */
  piDeskDefault: EditorSettingValue | null;
}

/**
 * The value that applies to an editor: the files layer whose glob names this file,
 * then the language layer, then the global layer, then the Pi Desk default.
 */
export function effectiveValue(file: EditorSettingsFile, id: string, scope: EditorScope = {}): EffectiveValue {
  const setting = EDITOR_SETTING_BY_ID.get(id);
  const piDeskDefault = setting?.default ?? null;
  if (!setting) return { value: null, layer: null, layerName: null, piDeskDefault: null };
  for (const [glob, layer] of Object.entries(file.files)) {
    if (!(id in layer)) continue;
    if (globMatches(glob, scope.fileName)) {
      return { value: layer[id]!, layer: "files", layerName: glob, piDeskDefault };
    }
  }
  if (scope.languageId) {
    const layer = file.language[scope.languageId];
    if (layer && id in layer) return { value: layer[id]!, layer: "language", layerName: scope.languageId, piDeskDefault };
  }
  if (id in file.global) return { value: file.global[id]!, layer: "global", layerName: null, piDeskDefault };
  return { value: piDeskDefault, layer: piDeskDefault === null ? null : "global", layerName: null, piDeskDefault };
}

/**
 * The values for one editor, merged through the layers. Values the app has no
 * default for are absent, so Monaco computes them for this platform.
 */
export function effectiveValues(file: EditorSettingsFile, scope: EditorScope = {}): EditorValues {
  const out: EditorValues = { ...editorDefaultsRecord() };
  for (const [id, value] of Object.entries(file.global)) out[id] = value;
  if (scope.languageId) {
    for (const [id, value] of Object.entries(file.language[scope.languageId] ?? {})) out[id] = value;
  }
  for (const [glob, layer] of Object.entries(file.files)) {
    if (!globMatches(glob, scope.fileName)) continue;
    for (const [id, value] of Object.entries(layer)) out[id] = value;
  }
  return out;
}

/** The option object for one editor, in the shape `monaco.editor.create` wants. */
export function monacoOptionsFor(file: EditorSettingsFile, scope: EditorScope = {}): Record<string, unknown> {
  return monacoOptionsOf(effectiveValues(file, scope));
}

// ---------------------------------------------------------------------------
// Indentation, decided the way VS Code decides it
// ---------------------------------------------------------------------------

export interface ResolvedIndentation {
  tabSize: number;
  insertSpaces: boolean;
  indentSize: number | "tabSize";
  /** The record's `editor.detectIndentation`, the value Monaco's detection runs on. */
  detectIndentation: boolean;
  /**
   * Where the decision came from: a layer the user wrote, the file's own
   * indentation, or the settings with nothing detected.
   */
  source: "user" | "detected" | "settings";
  detail: string;
}

export interface DetectedIndentation {
  tabSize: number | null;
  insertSpaces: boolean | null;
}

/**
 * The rule VS Code documents for `editor.detectIndentation`:
 *
 *  - detection on and the file's indentation was detected → the detected tab size
 *    and spaces, whatever the settings say.
 *  - detection on and nothing detected (the file has no indentation lines) → the
 *    settings, so `editor.tabSize` is honoured.
 *  - detection off → the settings, exactly.
 *  - a language or files layer that sets the indentation keys for this file wins
 *    over detection (VS Code: the explicit per-language setting is respected).
 *
 * `scoped` names the layers, `detected` what the model measured.
 */
export function resolveIndentation(
  values: EditorValues,
  detected: DetectedIndentation | null,
  scope: { languageSetsIndentation?: boolean } = {},
): ResolvedIndentation {
  const detect = values["editor.detectIndentation"] !== false;
  const tabSizeSetting = numberValue(values["editor.tabSize"], 4);
  const insertSpacesSetting = typeof values["editor.insertSpaces"] === "boolean" ? (values["editor.insertSpaces"] as boolean) : true;
  const rawIndent = values["editor.indentSize"];
  const indentSize: number | "tabSize" = typeof rawIndent === "number" ? rawIndent : "tabSize";
  const finish = (tabSize: number, insertSpaces: boolean, source: ResolvedIndentation["source"], detail: string): ResolvedIndentation => ({
    tabSize,
    insertSpaces,
    indentSize: indentSize === "tabSize" ? "tabSize" : Math.max(1, Math.round(indentSize)),
    detectIndentation: detect,
    source,
    detail,
  });

  if (scope.languageSetsIndentation) {
    return finish(tabSizeSetting, insertSpacesSetting, "user", "The language layer sets the indentation, so it wins over detection.");
  }
  if (!detect) {
    return finish(tabSizeSetting, insertSpacesSetting, "settings", "Detect indentation is off, so the settings decide.");
  }
  if (detected && (detected.tabSize !== null || detected.insertSpaces !== null)) {
    const tabSize = detected.tabSize ?? tabSizeSetting;
    const insertSpaces = detected.insertSpaces ?? insertSpacesSetting;
    const parts: string[] = [];
    if (detected.tabSize !== null) parts.push(`tab size ${detected.tabSize}`);
    if (detected.insertSpaces !== null) parts.push(detected.insertSpaces ? "spaces" : "tabs");
    return finish(tabSize, insertSpaces, "detected", `Detected from the file: ${parts.join(", ")}.`);
  }
  return finish(tabSizeSetting, insertSpacesSetting, "settings", "Detection is on, but this file has no indentation to read, so the settings decide.");
}

function numberValue(value: EditorSettingValue | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.round(value)) : fallback;
}

// ---------------------------------------------------------------------------
// The JSON form
// ---------------------------------------------------------------------------

/**
 * The whole record as one VS Code-shaped object:
 *
 * ```json
 * {
 *   "editor.tabSize": 2,
 *   "[typescript]": { "editor.tabSize": 4 },
 *   "*.md": { "editor.wordWrap": "on" }
 * }
 * ```
 */
export function toFlatJson(file: EditorSettingsFile): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(file.global)) flat[id] = value;
  for (const [language, layer] of Object.entries(file.language)) flat[`[${language}]`] = { ...layer };
  for (const [glob, layer] of Object.entries(file.files)) flat[glob] = { ...layer };
  return flat;
}

export interface FlatJsonRead {
  file: EditorSettingsFile;
  /** Ids that are not settings this Monaco has, as the reader wrote them. */
  unknownIds: string[];
  /** Scope keys that are neither a language block nor a files block. */
  unknownScopes: string[];
}

/** Read the VS Code-shaped object back. Unknown ids are reported, not stored. */
export function fromFlatJson(text: string): FlatJsonRead {
  const unknownIds: string[] = [];
  const unknownScopes: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`The JSON does not parse: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected one JSON object of settings.");
  const file: EditorSettingsFile = { version: EDITOR_SETTINGS_VERSION, global: {}, language: {}, files: {} };
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const language = /^\[(.+)\]$/.exec(key.trim());
    if (language) {
      const layer = cleanLayer(value);
      for (const id of Object.keys(asRecord(value))) if (!isEditorSettingId(id)) unknownIds.push(`[${language[1]}] › ${id}`);
      if (Object.keys(layer).length > 0) file.language[language[1]!] = layer;
      continue;
    }
    if (isEditorSettingId(key.trim())) {
      file.global[key.trim()] = normalizeValue(EDITOR_SETTING_BY_ID.get(key.trim())!, value);
      continue;
    }
    // A key shaped like a setting (`editor.x`, `pi.x`) is a setting the reader
    // mistyped, not a scope: say so, because "not a language or a glob" is no help
    // when the line reads `"editor.minimap.enbled": true`.
    if (typeof value !== "object" && LOOKS_LIKE_SETTING_ID.test(key.trim())) {
      unknownIds.push(key.trim());
      continue;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const layer = cleanLayer(value);
      for (const id of Object.keys(asRecord(value))) if (!isEditorSettingId(id)) unknownIds.push(`${key} › ${id}`);
      if (Object.keys(layer).length > 0) file.files[key.trim()] = layer;
      continue;
    }
    unknownScopes.push(key);
  }
  return { file, unknownIds, unknownScopes };
}

/** Shaped like a VS Code setting id: a dotted name, not a glob and not `[lang]`. */
const LOOKS_LIKE_SETTING_ID = /^[a-zA-Z][\w-]*(\.[\w-]+)+$/;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The JSON a user can paste into the JSON tab: the current record, formatted. */
export function settingsJsonText(file: EditorSettingsFile): string {
  return `${JSON.stringify(toFlatJson(file), null, 2)}\n`;
}

/**
 * The JSON that names only the ids whose values are not Pi Desk's own, with the
 * Pi Desk default of each beside it in a comment.
 */
export function userSettingsJsonText(file: EditorSettingsFile): string {
  const defaults = editorDefaultsRecord();
  const lines: string[] = [];
  const entries = Object.entries(file.global).filter(([id, value]) => defaults[id] !== value);
  for (const [id, value] of entries) {
    const setting = EDITOR_SETTING_BY_ID.get(id)!;
    const comment = setting.default === null ? "Monaco's own default" : `Pi Desk default ${JSON.stringify(setting.default)}`;
    lines.push(`  ${JSON.stringify(id)}: ${JSON.stringify(value)}, // ${comment}`);
  }
  for (const [language, layer] of Object.entries(file.language)) {
    lines.push(`  [${JSON.stringify(language)}]: {`);
    for (const [id, value] of Object.entries(layer)) lines.push(`    ${JSON.stringify(id)}: ${JSON.stringify(value)},`);
    lines.push("  },");
  }
  for (const [glob, layer] of Object.entries(file.files)) {
    lines.push(`  ${JSON.stringify(glob)}: {`);
    for (const [id, value] of Object.entries(layer)) lines.push(`    ${JSON.stringify(id)}: ${JSON.stringify(value)},`);
    lines.push("  },");
  }
  return lines.length > 0 ? `{\n${lines.join("\n")}\n}\n` : "{\n}\n";
}

// ---------------------------------------------------------------------------
// Change events
// ---------------------------------------------------------------------------

type SettingsListener = (file: EditorSettingsFile) => void;
const listeners = new Set<SettingsListener>();

/**
 * Subscribe to settings changes. The callback is handed the fresh record. The
 * `storage` event is included so a second window's change reaches this window's
 * editors; it fires only for *other* tabs, which is exactly its use here.
 */
export function subscribeEditorSettings(listener: SettingsListener): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", handleStorageEvent);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", handleStorageEvent);
  };
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== APP_PREF_KEYS.editorSettings) return;
  notifyEditorSettingsChanged();
}

export function notifyEditorSettingsChanged(): void {
  if (typeof document === "undefined") return;
  const file = readEditorSettings();
  for (const listener of [...listeners]) listener(file);
  document.dispatchEvent(new CustomEvent(EDITOR_SETTINGS_CHANGED));
}

/** The event a component can watch without importing a store. */
export const EDITOR_SETTINGS_CHANGED = "pi-web:editor-settings-changed";

// ---------------------------------------------------------------------------
// Languages and files this record mentions
// ---------------------------------------------------------------------------

/** The languages that have a layer, in the order a list wants them. */
export function languagesWithLayers(file: EditorSettingsFile): string[] {
  return Object.keys(file.language).sort((a, b) => a.localeCompare(b));
}

export function globsWithLayers(file: EditorSettingsFile): string[] {
  return Object.keys(file.files).sort((a, b) => a.localeCompare(b));
}

/** The ids a layer sets, in catalog order, so the page's rows stay in place. */
export function idsOfLayer(file: EditorSettingsFile, kind: EditorLayerKind, name: string | null): string[] {
  const layer = layerOf(file, kind, name);
  if (!layer) return [];
  const order = new Map(EDITOR_SETTINGS.map((setting, index) => [setting.id, index] as const));
  return Object.keys(layer).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

export { monacoKeyOf };
