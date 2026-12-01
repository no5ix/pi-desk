/**
 * The one place the Editor settings reach Monaco.
 *
 * Two things happen here, and only here:
 *
 *  - **options**: the record becomes an option object, per editor, and is handed
 *    to `editor.updateOptions`. Every editor on the page is registered here, so
 *    a change lands on all of them at once, and on the ones that open next
 *    (they read the record as they are created).
 *  - **keybindings**: the record becomes `monaco.editor.addKeybindingRules`. The
 *    previous batch is disposed first, so the keyboard always shows exactly one
 *    set of rules — no half-applied state, no rule that outlives the entry that
 *    made it.
 *
 * Why a registry and not a prop: the settings change while editors are open, and
 * an editor is created in three places (the file viewer, the diff viewer, a
 * side chat). Threading a settings object through each one is a fourth place for
 * the options to be assembled, and a missed one is an editor with the old
 * settings. A registration is one line at the creation site, and it hands this
 * module the live editor, which is what a settings change has to reach.
 *
 * Why `updateOptions` and not a new editor: an editor that is recreated on a
 * settings change loses the cursor, the selection, the undo stack and the scroll
 * position. `updateOptions` is the API for changing a live editor, and every
 * option in the catalog is one Monaco accepts there.
 *
 * Indentation, the one value with a rule attached: `resolveIndentation` in
 * `store.ts` spells the rule out, and this is where it is applied. When a
 * language or files layer sets the indentation, the app decides the numbers and
 * turns Monaco's detection off for that editor, model included — Monaco's
 * detection writes the *model's* options, and the model is what types the indent.
 * When detection is on, the model is left alone: Monaco has read the file, and it
 * knows better than a global number.
 *
 * A third surface decides the same numbers and is narrower than both: the file
 * viewer's Indentation row, which belongs to one document. It claims its model
 * (`claimModelIndentation`) and this module writes no indentation into a claimed
 * model, so the row's label and the Tab key agree.
 */

import {
  EDITOR_SETTINGS_CHANGED,
  effectiveValues,
  monacoOptionsFor,
  readEditorSettings,
  resolveIndentation,
  type EditorScope,
  type EditorSettingsFile,
  type ResolvedIndentation,
} from "./store.ts";
import {
  EDITOR_KEYBINDINGS_CHANGED,
  keybindingRulesOf,
  PI_DESK_COMMANDS,
  readKeybindings,
  removalTarget,
  subscribeKeybindings,
  effectiveKeybindings,
  type KeybindingsFile,
  type KeybindingRule,
} from "./keybindings.ts";
import { keybindingOf } from "./keys.ts";
import { globMatches } from "./store.ts";

/** The record, re-exported so a caller that creates an editor reads it once. */
export { readEditorSettings } from "./store.ts";

/** What `monaco.editor.addKeybindingRules` takes. */
export interface KeybindingRuleWire {
  keybinding: number;
  command: string | null;
  commandArgs?: Record<string, unknown> | null;
  when?: string | null;
}

interface DisposableLike {
  dispose(): void;
}

/**
 * The parts of `ITextModel` this module touches. `uri` is a property on the real
 * model, not a getter, and a structural type has to say so or a real editor is
 * not assignable to it.
 */
export interface EditorModelLike {
  getLanguageId(): string;
  readonly uri: { path: string; fsPath?: string; scheme?: string };
  updateOptions(options: { tabSize?: number; indentSize?: number | "tabSize"; insertSpaces?: boolean }): void;
  /** Hand the model back to detection, with the settings as its defaults. */
  detectIndentation?(defaultInsertSpaces: boolean, defaultTabSize: number): void;
  onDidChangeOptions?(listener: () => void): DisposableLike;
  getOptions?(): { tabSize: number; indentSize: number; insertSpaces: boolean } | undefined;
}

/** The parts of `ICodeEditor` this module touches. */
export interface EditorLike {
  updateOptions(options: Record<string, unknown>): void;
  getModel(): EditorModelLike | null;
  onDidDispose(listener: () => void): DisposableLike;
  onDidUpdateEditorModel?(listener: (event: { previousModel: EditorModelLike | null; newModel: EditorModelLike | null }) => void): DisposableLike;
}

/** The parts of the `monaco` module this module touches. */
export interface MonacoModuleLike {
  editor: {
    addKeybindingRules(rules: KeybindingRuleWire[]): DisposableLike;
    setTheme?(theme: string): void;
  };
}

// ---------------------------------------------------------------------------
// The live editors
// ---------------------------------------------------------------------------

interface EditorRegistration {
  monaco: MonacoModuleLike;
  editor: EditorLike;
  scope: (() => EditorScope) | null;
  /**
   * The view's own options, applied **over** the record on every apply.
   *
   * The record is the baseline and the file header owns a few switches that outrank
   * it for one open tab — the wrap toggle is the one that started this. A registry
   * that writes only the record erases them: registration applies the record the
   * moment the editor is created, so a header toggle set at creation was reset to
   * the record's value before the first paint, and the button did nothing.
   *
   * A function, read on every apply, for the same reason `scope` is one: the
   * toggle moves while the editor stays alive.
   */
  overrides: (() => Record<string, unknown>) | null;
  dispose: (() => void) | null;
  /** The model whose options this registration owns, and its option listener. */
  model: EditorModelLike | null;
  modelSubscription: DisposableLike | null;
  /** The last indentation this registration wrote into the model ("" = none). */
  lastDecision: string;
  /** The record the last apply used, so the model listener answers with the app's current decision. */
  lastFile: EditorSettingsFile | null;
}

/**
 * The registry, on `globalThis`: a Next hot reload re-evaluates this module, and
 * the editors of the open page are still alive. A module-level `Set` would be
 * replaced by an empty one, and the next settings change would find nothing to
 * update — the same reason `lib/rpc-manager.ts` keeps its sessions there.
 */
const REGISTRY_KEY = "__piEditorSettingsEditors";

function registry(): Set<EditorRegistration> {
  const scope = globalThis as Record<string, unknown>;
  if (!(scope[REGISTRY_KEY] instanceof Set)) scope[REGISTRY_KEY] = new Set<EditorRegistration>();
  return scope[REGISTRY_KEY] as Set<EditorRegistration>;
}

/** The file name and language an editor is showing, for the layer lookup. */
export function editorScopeOf(editor: EditorLike): EditorScope {
  const model = editor.getModel();
  if (!model) return {};
  const uri = model.uri;
  let fileName: string | null = null;
  if (uri) {
    if (typeof uri.fsPath === "string" && uri.fsPath) fileName = uri.fsPath;
    else if (typeof uri.path === "string" && uri.path) fileName = uri.path;
    else fileName = String(uri);
  }
  return { languageId: model.getLanguageId(), fileName };
}

/**
 * Register an editor so settings changes reach it. The returned function removes
 * it; `onDidDispose` is wired too, so a viewer that unmounts without calling it
 * cannot leave a dead editor in the set.
 *
 * `scope` is a function, read on every change: the same editor shows a different
 * file, and the language and files layers follow it.
 *
 * `overrides` is a function too, and it is the layer **above** the record: this
 * viewer's own switches (the header's word wrap) sit over the settings for this one
 * editor, and every apply — registration, a settings change, a model switch — keeps
 * them, because an apply that writes the record alone silently takes them away.
 */
export function registerMonacoEditor(
  monaco: MonacoModuleLike,
  editor: EditorLike,
  scope: (() => EditorScope) | null = null,
  overrides: (() => Record<string, unknown>) | null = null,
): () => void {
  const entry: EditorRegistration = { monaco, editor, scope, overrides, dispose: null, model: null, modelSubscription: null, lastDecision: "", lastFile: null };
  const disposables: DisposableLike[] = [];
  try {
    disposables.push(editor.onDidDispose(() => remove()));
  } catch {
    // An editor that cannot report its disposal is still worth updating once.
  }
  if (editor.onDidUpdateEditorModel) {
    try {
      disposables.push(editor.onDidUpdateEditorModel((event) => {
        // The viewer shows another file: the layers, the glob and the model the app
        // owns all change with it, so this editor is re-applied from the record.
        wireModel(entry, event.newModel ?? null);
        applyToRegistration(entry, readEditorSettings());
      }));
    } catch {
      // An editor that cannot report a model switch still follows every settings change.
    }
  }
  entry.dispose = () => {
    for (const disposable of disposables) disposable.dispose();
  };
  // One registration per live editor. The registry lives on `globalThis` and outlives
  // this module, so a hot reload re-registers the editor that is still on screen: the
  // older entry stays in the set and its `applyToRegistration` — the closure of the
  // module that made it, with no view overrides — keeps writing the record over the
  // tab's toggle for the life of that editor. Its listeners go (the new registration
  // adds its own); the editor is never disposed here.
  for (const existing of [...registry()]) {
    if (existing.editor !== editor) continue;
    registry().delete(existing);
    existing.modelSubscription?.dispose();
    existing.modelSubscription = null;
    existing.dispose?.();
  }
  registry().add(entry);
  applyToRegistration(entry, readEditorSettings());
  function remove(): void {
    registry().delete(entry);
    entry.modelSubscription?.dispose();
    entry.modelSubscription = null;
    entry.dispose?.();
  }
  return remove;
}

/** How many editors this page has registered, for the Debug panel. */
export function registeredEditorCount(): number {
  return registry().size;
}

/** The registered editors, for a page that wants to show what is live. */
export function registeredEditors(): { editor: EditorLike; scope: EditorScope }[] {
  return [...registry()].map((entry) => ({ editor: entry.editor, scope: entry.scope ? entry.scope() : editorScopeOf(entry.editor) }));
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** The setting ids that decide indentation. */
const INDENTATION_IDS = ["editor.tabSize", "editor.insertSpaces", "editor.indentSize", "editor.detectIndentation"] as const;

/**
 * Does a language or files layer set an indentation key for this scope? That is
 * the case in which the app, not Monaco's detection, decides the numbers —
 * VS Code's documented rule for a per-language indentation setting.
 */
export function layerSetsIndentation(file: EditorSettingsFile, scope: EditorScope): boolean {
  if (scope.languageId) {
    const layer = file.language[scope.languageId];
    if (layer && INDENTATION_IDS.some((id) => id in layer)) return true;
  }
  for (const [glob, layer] of Object.entries(file.files)) {
    if (!INDENTATION_IDS.some((id) => id in layer)) continue;
    if (globMatches(glob, scope.fileName)) return true;
  }
  return false;
}

/**
 * The models whose indentation the file viewer's own **Indentation** menu owns.
 *
 * Two surfaces decide a file's indentation, and they are not the same size. A
 * Settings language or files layer decides a whole language or a glob; the header's
 * Indentation row decides the one document the reader is looking at, and the row
 * prints the numbers the model carries. So the document's choice is the claim that
 * wins: a layer that kept writing into a claimed model would leave that row lying
 * and the reader's Tab key doing something else — and Monaco's model service applies
 * the page's shared configuration to every model, so a choice written once is not
 * safe from it either. A claimed model is left alone; releasing the claim ("Detect
 * indentation" in the same row) hands the file back to the layers and to detection.
 *
 * The set lives on `globalThis` for the same reason the editor registry does: a hot
 * reload re-evaluates this module while the page's models are still alive.
 */
const CLAIMS_KEY = "__piEditorSettingsDocumentIndentClaims";

function documentIndentClaims(): WeakSet<object> {
  const scope = globalThis as Record<string, unknown>;
  if (!(scope[CLAIMS_KEY] instanceof WeakSet)) scope[CLAIMS_KEY] = new WeakSet<object>();
  return scope[CLAIMS_KEY] as WeakSet<object>;
}

/**
 * Claim a model's indentation for the document's menu (`claim` true), or hand the
 * model back (false). The caller is `components/CodeEditor.tsx`, which is the only
 * place a per-document indentation choice exists.
 */
export function claimModelIndentation(model: EditorModelLike | null | undefined, claim: boolean): void {
  if (!model) return;
  const claims = documentIndentClaims();
  if (claim) claims.add(model);
  else claims.delete(model);
}

/** Does the document's menu own this model's indentation? */
export function modelIndentationIsClaimed(model: EditorModelLike | null | undefined): boolean {
  return model ? documentIndentClaims().has(model) : false;
}

/** The full option object for one editor's scope, indentation rule applied. */
export function editorOptionsOf(file: EditorSettingsFile, scope: EditorScope): Record<string, unknown> {
  const options = monacoOptionsFor(file, scope);
  // Indentation in the *editor* options is the page-global case, and it is a trap:
  // in the standalone build an editor's options are fed into the shared editor
  // configuration, and the model service applies that configuration to **every**
  // model. Two editors with different per-file indentation therefore fight, and the
  // one that wrote last decides the whole page (measured: a `*.ts` tabSize layer
  // pushed 8 into the shared configuration, a Markdown editor on the same page
  // pushed 5 and detection on, and the TypeScript model came out 5/on-tabs). So the
  // editor options carry the **Global** layer's indentation only, and a
  // language/files layer reaches the file through its model — see
  // `applyToRegistration`.
  const shared = resolveIndentation(effectiveValues(file, {}), null, { languageSetsIndentation: false });
  options["tabSize"] = shared.tabSize;
  options["insertSpaces"] = shared.insertSpaces;
  options["indentSize"] = shared.indentSize;
  options["detectIndentation"] = shared.detectIndentation;
  return options;
}

/** The indentation decision for one editor, for the page that explains it. */
export function indentationOf(file: EditorSettingsFile, scope: EditorScope): ResolvedIndentation {
  const values = effectiveValues(file, scope);
  return resolveIndentation(values, null, { languageSetsIndentation: layerSetsIndentation(file, scope) });
}

/** The Global layer's indentation — the numbers the shared configuration carries. */
export function sharedIndentation(file: EditorSettingsFile): ResolvedIndentation {
  return resolveIndentation(effectiveValues(file, {}), null, { languageSetsIndentation: false });
}

/**
 * The indentation this file's layers decide, or `null` when the file is left to
 * Monaco's detection. A language or files layer that names the indentation keys is
 * the app's decision; everything else is the file's own.
 */
function modelIndentation(file: EditorSettingsFile, scope: EditorScope, model: EditorModelLike | null = null): ResolvedIndentation | null {
  if (model && modelIndentationIsClaimed(model)) return null;
  return layerSetsIndentation(file, scope) ? indentationOf(file, scope) : null;
}

function decisionKey(indent: ResolvedIndentation | null): string {
  return indent ? `${indent.tabSize}/${indent.indentSize}/${indent.insertSpaces}` : "";
}

/** Write the app's numbers into the model, the file's own options. */
function writeModelIndentation(model: EditorModelLike, indent: ResolvedIndentation): void {
  const indentSize = indent.indentSize === "tabSize" ? indent.tabSize : indent.indentSize;
  const current = model.getOptions?.();
  if (current
    && current.tabSize === indent.tabSize
    && current.insertSpaces === indent.insertSpaces
    && current.indentSize === indentSize) {
    return;
  }
  try {
    model.updateOptions({
      tabSize: indent.tabSize,
      insertSpaces: indent.insertSpaces,
      indentSize,
    });
  } catch {
    // A disposed model: the editor is on its way out, and there is nothing to type into.
  }
}

/**
 * Follow the model's own option changes. The model service re-applies the shared
 * configuration to every model on its own schedule, so a per-file number written
 * once can be overwritten a tick later by the page's detection default. The handler
 * writes the app's decision back, and only when the numbers actually differ —
 * `updateOptions` with equal values is a no-op, so the two cannot ping-pong.
 */
function wireModel(registration: EditorRegistration, model: EditorModelLike | null): void {
  registration.modelSubscription?.dispose();
  registration.modelSubscription = null;
  registration.model = model;
  if (!model?.onDidChangeOptions) return;
  try {
    registration.modelSubscription = model.onDidChangeOptions(() => {
      const indent = modelIndentation(registration.lastFile ?? readEditorSettings(), registrationScope(registration), model);
      if (indent) {
        registration.lastDecision = decisionKey(indent);
        writeModelIndentation(model, indent);
        return;
      }
      // No layer decides this file's indentation: detection owns it. Nothing to write,
      // and the app's claim on the model is over.
      registration.lastDecision = "";
    });
  } catch {
    // A model that cannot report its options is still updated on every settings change.
  }
}

function registrationScope(entry: EditorRegistration): EditorScope {
  return entry.scope ? entry.scope() : editorScopeOf(entry.editor);
}

/**
 * Hand the settings to one editor.
 *
 * The editor's options carry the Global layer's indentation (see
 * `editorOptionsOf`); a language or files layer that decides the indentation is
 * written into the **model**, because the model is what types the indent. When a
 * layer stops deciding, the model is handed back to Monaco's detection
 * (`model.detectIndentation(defaults)`), so the file gets its own indentation back
 * rather than the number the app last wrote.
 */
export function applyToRegistration(entry: EditorRegistration, file: EditorSettingsFile): void {
  entry.lastFile = file;
  const scope = registrationScope(entry);
  const options = editorOptionsOf(file, scope);
  const overrides = entry.overrides?.();
  entry.editor.updateOptions(overrides ? { ...options, ...overrides } : options);
  const model = entry.editor.getModel();
  if (model && model !== entry.model) wireModel(entry, model);
  const indent = modelIndentation(file, scope, model);
  const key = decisionKey(indent);
  if (indent && model) {
    writeModelIndentation(model, indent);
  } else if (!indent && entry.lastDecision !== "" && model && !modelIndentationIsClaimed(model)) {
    // The layer that decided this file's indentation is gone: detection takes it back.
    const shared = sharedIndentation(file);
    try {
      model.detectIndentation?.(shared.insertSpaces, shared.tabSize);
    } catch {
      // A disposed model.
    }
  }
  entry.lastDecision = key;
}

/**
 * Hand the settings to one editor. `null` when this editor is not registered
 * (a viewer that has not finished mounting), in which case the creation path
 * applies the record itself.
 */
export function applyEditorSettingsTo(editor: EditorLike, file: EditorSettingsFile = readEditorSettings()): boolean {
  for (const entry of registry()) {
    if (entry.editor !== editor) continue;
    applyToRegistration(entry, file);
    return true;
  }
  return false;
}

/**
 * Apply the record to every registered editor. `readEditorSettings` is the
 * default, so the callers that mean "right now" pass nothing.
 */
export function applyEditorSettings(file: EditorSettingsFile = readEditorSettings()): number {
  const entries = [...registry()];
  for (const entry of entries) {
    try {
      applyToRegistration(entry, file);
    } catch {
      // One editor tearing down while the page applies its settings is not a reason
      // to leave the rest of them on the old values.
      registry().delete(entry);
    }
  }
  return entries.length;
}

// ---------------------------------------------------------------------------
// Keybindings
// ---------------------------------------------------------------------------

/**
 * The live keybinding registrations, one per `monaco` module. The module object is
 * the key because its keybinding service is global to the page: registering twice
 * against one module would put two sets of rules on one keyboard.
 */
const KEYBINDINGS_KEY = "__piEditorKeybindingRules";

function ruleRegistrations(): Map<MonacoModuleLike, DisposableLike> {
  const scope = globalThis as Record<string, unknown>;
  if (!(scope[KEYBINDINGS_KEY] instanceof Map)) scope[KEYBINDINGS_KEY] = new Map<MonacoModuleLike, DisposableLike>();
  return scope[KEYBINDINGS_KEY] as Map<MonacoModuleLike, DisposableLike>;
}

/**
 * Register the keybinding rules, replacing the previous batch.
 *
 * The old batch is disposed before the new one is added, so a rebind cannot leave
 * the old chord behind, and an unbind cannot keep firing. `addKeybindingRules`
 * registers dynamic rules at weight 1000, above every built-in, which is the
 * whole reason a user's shortcut beats the editor's own.
 */
export function registerEditorKeybindings(monaco: MonacoModuleLike, file: KeybindingsFile = readKeybindings()): KeybindingRule[] {
  const rules = keybindingRulesOf(file);
  const registrations = ruleRegistrations();
  registrations.get(monaco)?.dispose();
  if (rules.length === 0) {
    // Nothing to add: an empty batch is a disposable that keeps the previous
    // rules off the keyboard with nothing in its place, which is the state, but a
    // call into Monaco for no rule at all is work for no reader.
    registrations.delete(monaco);
    return rules;
  }
  const disposable = monaco.editor.addKeybindingRules(rules);
  registrations.set(monaco, disposable);
  return rules;
}

/** The rules a module currently has registered, for the page that lists them. */
export function disposeEditorKeybindings(monaco: MonacoModuleLike): void {
  const registrations = ruleRegistrations();
  registrations.get(monaco)?.dispose();
  registrations.delete(monaco);
}

/**
 * Pi Desk's own editor commands, registered on one editor.
 *
 * An action's chords ride on its registration, because that is the only way a
 * command this app invents gets a key at all: Monaco's global command registry
 * gains the handler while it registers the keybinding, so a command registered
 * with no key is callable from the palette and takes no key — which is exactly
 * what an unbind means.
 *
 * The chords are read from the record, so a shortcut changed in the shortcuts
 * page is the chord that gets registered, and there is no literal key in the
 * editor to fight it. The record's change re-registers: one disposable, one set
 * of chords, no stale key.
 */
export interface EditorCommandDescriptor {
  id: string;
  label: string;
  run(): void;
  /** A context expression the command needs the editor for, e.g. `editorTextFocus`. */
  precondition?: string | null;
  /** Where the command also belongs in the editor's context menu. */
  contextMenuGroupId?: string;
  contextMenuOrder?: number;
}

interface EditorWithActions extends EditorLike {
  addAction(descriptor: {
    id: string;
    label: string;
    keybindings?: number[];
    run: () => void;
    precondition?: string;
    contextMenuGroupId?: string;
    contextMenuOrder?: number;
  }): DisposableLike;
}

export function registerEditorCommands(
  editor: EditorWithActions,
  commands: readonly EditorCommandDescriptor[],
  chords: Record<string, string[]> = piDeskChords(),
): () => void {
  let disposables: DisposableLike[] = [];
  const register = (chordsByCommand: Record<string, string[]>): void => {
    for (const disposable of disposables) disposable.dispose();
    disposables = [];
    for (const command of commands) {
      const keys = (chordsByCommand[command.id] ?? [])
        .map((chord) => keybindingOf(chord))
        .filter((value): value is number => value !== null);
      disposables.push(editor.addAction({
        id: command.id,
        label: command.label,
        keybindings: keys.length > 0 ? keys : undefined,
        run: () => command.run(),
        precondition: command.precondition ?? undefined,
        contextMenuGroupId: command.contextMenuGroupId,
        contextMenuOrder: command.contextMenuOrder,
      }));
    }
  };
  register(chords);
  const stop = subscribeKeybindings((file) => register(piDeskChords(file)));
  return () => {
    stop();
    for (const disposable of disposables) disposable.dispose();
    disposables = [];
  };
}

/**
 * The live chords of Pi Desk's own commands, `id → words`, from the record: the
 * app's default chord unless the user's entries moved it, and no chord at all
 * when the user unbound it.
 */
export function piDeskChords(file: KeybindingsFile = readKeybindings()): Record<string, string[]> {
  const chords = new Map<string, string[]>();
  const silenced = new Set<string>();
  for (const entry of effectiveKeybindings(file)) {
    if (entry.kind !== "pi-desk") continue;
    const target = removalTarget(entry.command);
    if (entry.unbound) {
      // A removal silences its own chord, not the command: a user who unbound
      // `mod+s` and added `mod+k mod+s` has one key, not none.
      silenced.add(`${target}\u0000${entry.key}`);
      continue;
    }
    const list = chords.get(target) ?? [];
    if (!list.includes(entry.key)) list.push(entry.key);
    chords.set(target, list);
  }
  const out: Record<string, string[]> = {};
  for (const command of PI_DESK_COMMANDS) {
    const list = chords.get(command.id) ?? [command.key];
    out[command.id] = list.filter((key) => !silenced.has(`${command.id}\u0000${key}`));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The subscription a page sets up once
// ---------------------------------------------------------------------------

/**
 * Keep one Monaco module in step with the record: the options of every registered
 * editor and the keybinding rules, on every change, from this window and from the
 * other windows of the same browser (`store.ts` listens to the `storage` event).
 *
 * Returns the teardown. Call it from the effect that loads Monaco, so a hot
 * reload does not stack subscriptions.
 */
const SYNCED_KEY = "__piEditorSettingsSynced";

function syncedModules(): Map<MonacoModuleLike, () => void> {
  const scope = globalThis as Record<string, unknown>;
  if (!(scope[SYNCED_KEY] instanceof Map)) scope[SYNCED_KEY] = new Map<MonacoModuleLike, () => void>();
  return scope[SYNCED_KEY] as Map<MonacoModuleLike, () => void>;
}

export function syncMonacoWithEditorSettings(monaco: MonacoModuleLike, events: SettingsEvents = defaultEvents()): () => void {
  // One sync per Monaco module: the module's keybinding service and its option
  // registry are global to the page, so a second editor mounting must not add a
  // second subscription that registers the same rules again.
  const synced = syncedModules();
  const existing = synced.get(monaco);
  if (existing) return existing;
  const apply = (): void => {
    // Both records are re-read: an editor's live keys are the options it has plus
    // the keys it has, and a change to one store can move the other's answer (a
    // Markdown unbind takes a chord away from a command the options do not name).
    applyEditorSettings(readEditorSettings());
    registerEditorKeybindings(monaco, readKeybindings());
  };
  const off = events.subscribe(apply);
  apply();
  const stop = (): void => {
    off();
    disposeEditorKeybindings(monaco);
    if (synced.get(monaco) === stop) synced.delete(monaco);
  };
  synced.set(monaco, stop);
  return stop;
}

interface SettingsEvents {
  subscribe(listener: () => void): () => void;
}

function defaultEvents(): SettingsEvents {
  return {
    subscribe(listener: () => void): () => void {
      if (typeof document === "undefined") return () => undefined;
      const handler = () => listener();
      document.addEventListener(EDITOR_SETTINGS_CHANGED, handler);
      document.addEventListener(EDITOR_KEYBINDINGS_CHANGED, handler);
      return () => {
        document.removeEventListener(EDITOR_SETTINGS_CHANGED, handler);
        document.removeEventListener(EDITOR_KEYBINDINGS_CHANGED, handler);
      };
    },
  };
}

