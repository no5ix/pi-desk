/**
 * An entry is the object VS Code's `keybindings.json` holds:
 *
 * ```json
 * { "key": "alt+o", "command": "editor.action.toggleColumnSelection",
 *   "when": "editorTextFocus", "args": null }
 * ```
 *
 * `key` is a chord in the words of `keys.ts` (`mod+k mod+s` for a chord
 * sequence). `when` is a context expression Monaco evaluates (the find widget
 * raises `findWidgetVisible`, the rename input raises `renameVisible`), and
 * `args` is the payload the command receives.
 *
 * A command written with a leading minus removes a key instead of binding one —
 * VS Code's documented unbind form, and the mechanism the installed Monaco
 * implements in `KeybindingResolver.handleRemovals`: a rule for `-editor.action.foo`
 * at a chord drops *that chord's* default rule, matching the `when` clause when
 * the entry states one. So an unbind names a chord, not a command alone, and a
 * command with several defaults (`f8` and `shift+f8`) can lose one of them.
 *
 * Stored per command, not as one flat list: every row operation on the page is a
 * statement about one command (rebind it, unbind a chord, reset it), and a list
 * keyed by command makes each of those one small edit that cannot disturb another
 * command's keys. The JSON tab writes and reads the flat VS Code array form.
 *
 * What wins is decided by Monaco, and this file mirrors its rules so the page can
 * say what will happen before the user presses the key. `addKeybindingRules`
 * registers *dynamic* rules at weight 1000, above every built-in
 * (`KeybindingWeight` is 0 for the editor core, 60 for contributions). Then
 * `KeybindingResolver._addKeyPress`, scanning the rules of one chord, drops a
 * rule the newer one covers — the newer one's `when` has to be included in the
 * older one's, and a rule with no `when` ("always") is included in every clause.
 * So:
 *
 *  - a user binding at a chord **with no** `when` replaces that chord's default,
 *    conditional clause and all;
 *  - a user binding at a chord **with** a `when` sits beside the defaults of that
 *    chord, and Monaco picks by context;
 *  - a user binding at one chord leaves the command's other default chords alone;
 *  - `-command` at a chord unbinds that chord and nothing else.
 *
 * `effectiveKeybindings` computes exactly that list, and `keybindingRulesOf`
 * turns it into the rules `apply.ts` registers.
 */

import { APP_PREF_KEYS, getPref, setPref } from "../../app-prefs.ts";
import { MARKDOWN_COMMANDS } from "../markdown/commands.ts";
import { loadMarkdownSettings } from "../markdown/config.ts";
import { MONACO_ACTION_LABELS, MONACO_COMMANDS_WITHOUT_DEFAULT_CHORD, MONACO_DEFAULT_KEYBINDINGS, MONACO_VERSION } from "./monaco-generated.ts";
import { chordOf, keybindingOf, keybindingLabel, parseKeybinding, type KeyboardPlatform } from "./keys.ts";

/** One keybinding, as the user writes it. */
export interface KeybindingEntry {
  /** The chord, in this file's words. An unbind names the chord it silences. */
  key: string;
  /**
   * The command to run. A leading `-` is VS Code's unbind form: it removes the
   * default rule of that command at this chord.
   */
  command: string;
  when?: string | null;
  args?: Record<string, unknown> | null;
}

/** The command a removal entry targets, without its minus. */
export function removalTarget(command: string): string {
  return command.startsWith("-") ? command.slice(1) : command;
}

/** Is this entry an unbind? */
export function isRemoval(entry: Pick<KeybindingEntry, "command">): boolean {
  return entry.command.startsWith("-");
}

/** The user's keybindings, keyed by the command each entry retargets. */
export type KeybindingsFile = Record<string, KeybindingEntry[]>;

/** Where a command comes from. */
export type CommandKind = "monaco" | "pi-desk" | "markdown";

export interface CommandDefault {
  key: string;
  when: string | null;
  /** `primary` is the chord the label usually shows; `secondary` is an extra one. */
  kind: "primary" | "secondary";
  /** The source file in the installed Monaco the rule was read from. */
  source: string | null;
  /** Set when the default only exists on one platform. */
  platform: "win" | "linux" | "mac" | null;
}

export interface CommandInfo {
  id: string;
  /** English label; `labelKey` is the translated one when Pi Desk owns the command. */
  label: string;
  labelKey: string | null;
  kind: CommandKind;
  defaults: CommandDefault[];
  /** A command Monaco has no key for at all, so the row says "No default". */
  hasNoDefault: boolean;
}

/** One row of the list: a binding that is live, and why. */
export interface EffectiveKeybinding {
  key: string;
  command: string;
  when: string | null;
  args: Record<string, unknown> | null;
  source: "user" | "default";
  kind: CommandKind;
  label: string;
  labelKey: string | null;
  /** The default this entry took over, for the row's "was …" hint. */
  replaces: { key: string; when: string | null } | null;
  /** True for the entry that unbinds a chord. */
  unbound: boolean;
}

// ---------------------------------------------------------------------------
// The command catalog
// ---------------------------------------------------------------------------

/**
 * Pi Desk's own editor commands. Their ids are registered by `CodeEditor.tsx`
 * through `editor.addAction`, and their chords come from this table: the app has
 * no hard-coded keybinding path, so a shortcut a user changes is changed in one
 * place. `labelKey` names the i18n message the page shows.
 */
export interface PiDeskCommand {
  id: string;
  label: string;
  labelKey: string;
  key: string;
  when: string | null;
}

export const PI_DESK_COMMANDS: readonly PiDeskCommand[] = [
  { id: "pi.editor.save", label: "Save file", labelKey: "editor.command.save", key: "mod+s", when: "editorTextFocus" },
  { id: "pi.editor.find", label: "Find in file", labelKey: "editor.command.find", key: "mod+f", when: "editorTextFocus" },
  // Undo and redo in the Diff pane's right column, where Monaco's core `undo` cannot reach:
  // it is a `MultiCommand` whose first implementation asks the code editor service which
  // editor has text focus, and in a standalone page that service does not know a diff
  // editor's sub-editors, so the keystroke falls through to the browser's textarea undo.
  // The pane registers these in its place (see `MonacoDiffView.tsx`), on these chords.
  { id: "pi.editor.undo", label: "Undo", labelKey: "editor.command.undo", key: "mod+z", when: "editorTextFocus" },
  { id: "pi.editor.redo", label: "Redo", labelKey: "editor.command.redo", key: "mod+shift+z", when: "editorTextFocus" },
];

const PI_DESK_BY_ID = new Map(PI_DESK_COMMANDS.map((command) => [command.id, command] as const));

/** Commands Pi Desk registers itself, in the id family the app owns. */
function isPiDeskCommandId(id: string): boolean {
  return id.startsWith("pi.editor.");
}

function isMarkdownCommandId(id: string): boolean {
  return id.startsWith("pi.markdown.");
}

const DEFAULTS_BY_COMMAND = new Map<string, CommandDefault[]>();
for (const rule of MONACO_DEFAULT_KEYBINDINGS) {
  const chord = chordOf(rule.keybinding);
  if (!chord) continue;
  const list = DEFAULTS_BY_COMMAND.get(rule.command) ?? [];
  DEFAULTS_BY_COMMAND.set(rule.command, list);
  const existing = list.find((def) => def.key === chord && def.when === rule.when);
  if (!existing) {
    list.push({ key: chord, when: rule.when, kind: rule.kind, source: rule.source, platform: rule.platform });
    continue;
  }
  // Monaco registers a platform rule beside the rule that applies everywhere —
  // `cursorDown` carries `primary: down` and `mac: { primary: down }` — and a page
  // row is the *binding*: command, chord, `when` clause. Two rows for one binding are
  // the same row twice, and the list keys a row by that triple, so React met two
  // children with one key (`cancelSelection|escape|textInputFocus`) and was free to
  // drop one. The wider rule wins: a chord for every platform outranks the variant.
  if (existing.kind === "secondary" && rule.kind === "primary") existing.kind = "primary";
  if (existing.platform !== null && rule.platform === null) existing.platform = null;
}

const CHORDLESS = new Set(MONACO_COMMANDS_WITHOUT_DEFAULT_CHORD);

/** Every command id the installed Monaco knows, plus Pi Desk's own. */
export const MONACO_COMMAND_IDS: readonly string[] = Object.keys(MONACO_ACTION_LABELS).sort();

/**
 * The commands the page can list.
 *
 * The Markdown layer's commands carry their own chords, and those chords belong
 * to Settings › Markdown (the record in `lib/editor/markdown/config.ts`). They
 * are listed here so one search finds every key in the editor, and their default
 * is read from that record, so the page never shows a chord the app does not use.
 */
export function commandCatalog(markdownChords: Record<string, string[]> = markdownCommandChords()): CommandInfo[] {
  const commands: CommandInfo[] = [];
  for (const id of MONACO_COMMAND_IDS) {
    const defaults = DEFAULTS_BY_COMMAND.get(id) ?? [];
    commands.push({
      id,
      label: MONACO_ACTION_LABELS[id] ?? id,
      labelKey: null,
      kind: "monaco",
      defaults,
      hasNoDefault: defaults.length === 0 && CHORDLESS.has(id),
    });
  }
  for (const command of PI_DESK_COMMANDS) {
    commands.push({
      id: command.id,
      label: command.label,
      labelKey: command.labelKey,
      kind: "pi-desk",
      defaults: [{ key: command.key, when: command.when, kind: "primary", source: "pi-desk", platform: null }],
      hasNoDefault: false,
    });
  }
  for (const command of MARKDOWN_COMMANDS) {
    const chords = markdownChords[command.id] ?? [];
    commands.push({
      id: command.id,
      label: command.titleKey,
      labelKey: command.titleKey,
      kind: "markdown",
      defaults: chords.map((key) => ({ key, when: null, kind: "primary" as const, source: "markdown-commands", platform: null })),
      hasNoDefault: chords.length === 0,
    });
  }
  return commands.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

/**
 * The Markdown layer's own chords, as `id → words`. They live in the command
 * table (`lib/editor/markdown/commands.ts`), and the Markdown settings' one
 * switch turns them all off; when it is off, these commands have no keys.
 */
export function markdownCommandChords(): Record<string, string[]> {
  const enabled = loadMarkdownSettings().shortcutsEnabled;
  const out: Record<string, string[]> = {};
  for (const command of MARKDOWN_COMMANDS) {
    out[command.id] = enabled ? (command.keybindings ?? []).slice() : [];
  }
  return out;
}

/**
 * The chords to hand `registerMarkdownCommands` for the Markdown commands a user
 * has rebound in the shortcuts page. Only the commands an entry names are
 * present. A command left with no chord — unbound, or bound only by removals —
 * is an empty list, which registers the command with no key at all.
 */
export function markdownChordOverrides(file: KeybindingsFile = readKeybindings()): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [command, entries] of Object.entries(file)) {
    if (!isMarkdownCommandId(command)) continue;
    const chords: string[] = [];
    for (const entry of entries) {
      if (isRemoval(entry)) continue;
      const parsed = parseKeybinding(entry.key);
      if (!parsed.error) chords.push(parsed.chord);
    }
    // The user's list replaces the built-in chords wholesale: an entry that names
    // a key for this command is the app's answer for it, and an unbind with no
    // binding beside it says the command takes no key.
    out[command] = chords;
  }
  return out;
}

/** Everything the page needs to know about one command. */
export function commandInfo(id: string, markdownChords?: Record<string, string[]>): CommandInfo {
  if (isPiDeskCommandId(id) || PI_DESK_BY_ID.has(id)) {
    const command = PI_DESK_BY_ID.get(id);
    if (command) {
      return {
        id: command.id,
        label: command.label,
        labelKey: command.labelKey,
        kind: "pi-desk",
        defaults: [{ key: command.key, when: command.when, kind: "primary", source: "pi-desk", platform: null }],
        hasNoDefault: false,
      };
    }
  }
  if (isMarkdownCommandId(id)) {
    const command = MARKDOWN_COMMANDS.find((candidate) => candidate.id === id);
    if (command) {
      const chords = (markdownChords ?? markdownCommandChords())[id] ?? [];
      return {
        id,
        label: command.titleKey,
        labelKey: command.titleKey,
        kind: "markdown",
        defaults: chords.map((key) => ({ key, when: null, kind: "primary", source: "markdown-commands", platform: null })),
        hasNoDefault: chords.length === 0,
      };
    }
  }
  const label = MONACO_ACTION_LABELS[id];
  if (label) {
    return {
      id,
      label,
      labelKey: null,
      kind: "monaco",
      defaults: DEFAULTS_BY_COMMAND.get(id) ?? [],
      hasNoDefault: !DEFAULTS_BY_COMMAND.has(id) && CHORDLESS.has(id),
    };
  }
  // A command a user typed by hand, or one Monaco registers without a label.
  return {
    id,
    label: id,
    labelKey: null,
    kind: isMarkdownCommandId(id) ? "markdown" : isPiDeskCommandId(id) ? "pi-desk" : "monaco",
    defaults: DEFAULTS_BY_COMMAND.get(id) ?? [],
    hasNoDefault: !DEFAULTS_BY_COMMAND.has(id),
  };
}

// ---------------------------------------------------------------------------
// The stored record
// ---------------------------------------------------------------------------

export const EMPTY_KEYBINDINGS: KeybindingsFile = {};

/** One stored entry, checked. A chord that cannot bind is refused, with a reason. */
export function cleanEntry(raw: unknown): { entry: KeybindingEntry | null; error: string | null } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { entry: null, error: "not an object" };
  const record = raw as Record<string, unknown>;
  const command = typeof record.command === "string" ? record.command.trim() : "";
  if (!command) return { entry: null, error: "no command" };
  const text = typeof record.key === "string" ? record.key.trim().toLowerCase() : "";
  if (!text) return { entry: null, error: "no key" };
  const parsed = parseKeybinding(text);
  if (parsed.error) return { entry: null, error: parsed.error };
  const when = typeof record.when === "string" && record.when.trim() ? record.when.trim() : null;
  const args = record.args && typeof record.args === "object" && !Array.isArray(record.args)
    ? (record.args as Record<string, unknown>)
    : null;
  return { entry: { key: parsed.chord, command, when, args }, error: null };
}

/**
 * The stored record, with entries that cannot bind dropped. Never throws.
 *
 * Both shapes are read: the object this app stores (command → its entries), and
 * the array a reader pastes out of VS Code's `keybindings.json`. Entries are
 * filed under the command they name, a removal under the command it silences.
 */
export function parseKeybindings(text: string | null | undefined): KeybindingsFile {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  const entries: KeybindingEntry[] = Array.isArray(parsed)
    ? parsed.map(cleanEntry).flatMap((result) => (result.entry ? [result.entry] : []))
    : parsed && typeof parsed === "object"
      ? Object.entries(parsed as Record<string, unknown>).flatMap(([command, value]) => {
        const list = Array.isArray(value) ? value : [value];
        return list.map((item) => ({
          ...(item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {}),
          command: (item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).command === "string"
            ? ((item as Record<string, unknown>).command as string)
            : command),
        })).flatMap((item) => cleanEntry(item).entry ?? []);
      })
      : [];
  const file: KeybindingsFile = {};
  for (const entry of entries) {
    const bucket = removalTarget(entry.command);
    const list = file[bucket] ?? [];
    if (!list.some((existing) => existing.key === entry.key && (existing.when ?? null) === (entry.when ?? null))) {
      list.push(entry);
    }
    file[bucket] = list;
  }
  return file;
}

export function readKeybindings(): KeybindingsFile {
  return parseKeybindings(getPref(APP_PREF_KEYS.editorKeybindings));
}

export function writeKeybindings(file: KeybindingsFile): void {
  const pruned: KeybindingsFile = {};
  for (const [command, entries] of Object.entries(file)) {
    const kept = entries.filter((entry) => (entry.key ? parseKeybinding(entry.key).chord === entry.key : false) && removalTarget(entry.command) === command);
    if (kept.length > 0) pruned[command] = kept;
  }
  setPref(APP_PREF_KEYS.editorKeybindings, JSON.stringify(pruned));
  notifyKeybindingsChanged();
}

// ---------------------------------------------------------------------------
// Change events
// ---------------------------------------------------------------------------

/** The event a keybinding change dispatches, beside `store.ts`'s settings event. */
export const EDITOR_KEYBINDINGS_CHANGED = "pi-web:editor-keybindings-changed";

type KeybindingsListener = (file: KeybindingsFile) => void;
const keybindingsListeners = new Set<KeybindingsListener>();

/**
 * Subscribe to keybinding changes. The `storage` event is watched so a second
 * window's rebind reaches this window's editors; it fires only for other tabs,
 * which is exactly its use here.
 */
export function subscribeKeybindings(listener: KeybindingsListener): () => void {
  keybindingsListeners.add(listener);
  if (keybindingsListeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", handleKeybindingsStorageEvent);
  }
  return () => {
    keybindingsListeners.delete(listener);
    if (keybindingsListeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", handleKeybindingsStorageEvent);
  };
}

function handleKeybindingsStorageEvent(event: StorageEvent): void {
  if (event.key !== APP_PREF_KEYS.editorKeybindings) return;
  notifyKeybindingsChanged();
}

export function notifyKeybindingsChanged(): void {
  if (typeof document === "undefined") return;
  const file = readKeybindings();
  for (const listener of [...keybindingsListeners]) listener(file);
  document.dispatchEvent(new CustomEvent(EDITOR_KEYBINDINGS_CHANGED));
}

// ---------------------------------------------------------------------------
// Row operations (pure: each returns the next record)
// ---------------------------------------------------------------------------

/**
 * Bind a chord to a command. One entry per (chord, `when`) pair, so re-adding the
 * row the page already shows edits it in place instead of stacking a duplicate.
 */
export function withKeybinding(file: KeybindingsFile, entry: KeybindingEntry): KeybindingsFile {
  const chord = parseKeybinding(entry.key).chord;
  if (!chord) return file;
  const when = entry.when ?? null;
  const target = removalTarget(entry.command);
  const list = (file[target] ?? []).filter((existing) => !(existing.key === chord && (existing.when ?? null) === when));
  list.push({ key: chord, command: entry.command.startsWith("-") ? `-${target}` : target, when, args: entry.args ?? null });
  return withCommandList(file, target, list);
}

/**
 * Change a command's key: the user's own chords for that command are replaced by
 * this one, so "Change" does not leave the old chord running beside the new.
 *
 * The removals the user wrote are kept: they are the chords taken away from the
 * command's defaults, and a key change says nothing about them.
 */
export function withOnlyChord(file: KeybindingsFile, entry: KeybindingEntry): KeybindingsFile {
  const target = removalTarget(entry.command);
  const kept = (file[target] ?? []).filter((existing) => isRemoval(existing));
  return withKeybinding(withCommandList(file, target, kept), entry);
}

/** Remove the entry of one chord, and of one `when` clause when one is given. */
export function withoutKeybinding(file: KeybindingsFile, entry: { command: string; key?: string | null; when?: string | null }): KeybindingsFile {
  const target = removalTarget(entry.command);
  const when = entry.when ?? null;
  const list = (file[target] ?? []).filter((existing) => {
    if ((existing.when ?? null) !== when) return true;
    if (entry.key !== undefined && entry.key !== null && existing.key !== entry.key) return true;
    return false;
  });
  return withCommandList(file, target, list);
}

/**
 * Silence one chord of one command: VS Code's `-command` form, which removes that
 * chord's default rule and leaves the command's other chords alone.
 */
export function withUnboundChord(file: KeybindingsFile, command: string, key: string, when: string | null = null): KeybindingsFile {
  const target = removalTarget(command);
  const chord = parseKeybinding(key).chord;
  if (!chord) return file;
  // One removal entry per chord: an older binding of the same chord is replaced,
  // so the row cannot show "bound" and "unbound" for the same key at once.
  const clean = (file[target] ?? []).filter((existing) => existing.key !== chord || (existing.when ?? null) !== when);
  clean.push({ key: chord, command: `-${target}`, when, args: null });
  return withCommandList(file, target, clean);
}

/** Drop every entry of one command, so all its default chords come back. */
export function withCommandReset(file: KeybindingsFile, command: string): KeybindingsFile {
  return withCommandList(file, removalTarget(command), []);
}

function withCommandList(file: KeybindingsFile, command: string, list: KeybindingEntry[]): KeybindingsFile {
  const next = { ...file };
  if (list.length === 0) delete next[command];
  else next[command] = list;
  return next;
}

// ---------------------------------------------------------------------------
// What is live
// ---------------------------------------------------------------------------

/** Does a removal entry target this default rule? Monaco's own matching. */
function removalCovers(entry: KeybindingEntry, def: CommandDefault): boolean {
  if (entry.key !== def.key) return false;
  const when = entry.when ?? null;
  // An entry with no `when` means "always", and the installed Monaco treats that
  // as covering the default's clause.
  if (when === null) return true;
  return when === (def.when ?? null);
}

/** Does a live user rule at this chord cover this default rule? */
function rebindCovers(entry: KeybindingEntry, def: CommandDefault): boolean {
  if (isRemoval(entry) || entry.key !== def.key) return false;
  const when = entry.when ?? null;
  if (when === null) return true;
  return when === (def.when ?? null);
}

/**
 * Every binding that is live, in the order Monaco sees them: the user's entries
 * first, then the default rules the user's record leaves standing. The two
 * covering rules above are Monaco's, read off its resolver.
 */
export function effectiveKeybindings(file: KeybindingsFile, catalog: CommandInfo[] = commandCatalog()): EffectiveKeybinding[] {
  const byId = new Map(catalog.map((info) => [info.id, info] as const));
  const out: EffectiveKeybinding[] = [];
  for (const entries of Object.values(file)) {
    for (const entry of entries) {
      const target = removalTarget(entry.command);
      const info = byId.get(target) ?? commandInfo(target);
      const parsed = parseKeybinding(entry.key);
      if (parsed.error) continue;
      const replaces = info.defaults.find((def) => def.key === parsed.chord && (entry.when ?? null) === (def.when ?? null))
        ?? info.defaults.find((def) => def.key === parsed.chord);
      out.push({
        key: parsed.chord,
        command: entry.command,
        when: entry.when ?? null,
        args: entry.args ?? null,
        source: "user",
        kind: info.kind,
        label: info.label,
        labelKey: info.labelKey,
        replaces: replaces ? { key: replaces.key, when: replaces.when } : null,
        unbound: isRemoval(entry),
      });
    }
  }
  for (const info of catalog) {
    const entries = file[info.id] ?? [];
    if (entries.length === 0) {
      for (const def of info.defaults) pushDefault(out, info, def);
      continue;
    }
    for (const def of info.defaults) {
      if (entries.some((entry) => isRemoval(entry) && removalCovers(entry, def))) continue;
      if (entries.some((entry) => rebindCovers(entry, def))) continue;
      pushDefault(out, info, def);
    }
  }
  return out;
}

function pushDefault(out: EffectiveKeybinding[], info: CommandInfo, def: CommandDefault): void {
  out.push({
    key: def.key,
    command: info.id,
    when: def.when,
    args: null,
    source: "default",
    kind: info.kind,
    label: info.label,
    labelKey: info.labelKey,
    replaces: null,
    unbound: false,
  });
}

/**
 * The keys of the Keyboard Shortcuts page's rows, in row order.
 *
 * A row is one live binding — command, chord, `when` clause — and that is its key.
 * `DEFAULTS_BY_COMMAND` merges the rules that collapse onto one binding (a Mac rule
 * beside the rule for every platform), so a repeat here means the data handed the
 * page the same binding twice. The counter keeps the keys unique regardless: two
 * children with one key is a React warning, an identity it cannot keep across
 * updates, and a row it is free to drop.
 */
export function rowKeys(rows: readonly EffectiveKeybinding[]): string[] {
  const used = new Map<string, number>();
  return rows.map((entry) => {
    const base = `${entry.source}|${entry.command}|${entry.key}|${entry.when ?? ""}`;
    const repeat = used.get(base) ?? 0;
    used.set(base, repeat + 1);
    return repeat ? `${base}#${repeat}` : base;
  });
}

/**
 * The chords more than one command is answering, keyed by chord.
 *
 * Two kinds, and the page separates them. A chord a user entry is answering is
 * actionable: that is the shortcut the user chose meeting an editor key. A chord
 * only Monaco's own defaults share is a fact about the installed editor —
 * `alt+down` answers four rules of the `altIsNotBound` family — and the page says
 * so instead of presenting it as the user's problem.
 *
 * A group whose `when` clauses differ is marked conditional: Monaco picks between
 * its members by context (the find widget, the rename input, the accessibility
 * mode), so the keys may never collide in practice.
 */
export function keybindingConflicts(effective: EffectiveKeybinding[]): Map<string, { entries: EffectiveKeybinding[]; conditional: boolean; userInvolved: boolean }> {
  const byChord = new Map<string, EffectiveKeybinding[]>();
  for (const entry of effective) {
    if (entry.unbound || !entry.key) continue;
    const list = byChord.get(entry.key) ?? [];
    list.push(entry);
    byChord.set(entry.key, list);
  }
  const out = new Map<string, { entries: EffectiveKeybinding[]; conditional: boolean; userInvolved: boolean }>();
  for (const [chord, entries] of byChord) {
    const commands = new Set(entries.map((entry) => removalTarget(entry.command)));
    if (commands.size < 2) continue;
    const whens = new Set(entries.map((entry) => entry.when ?? ""));
    out.set(chord, {
      entries,
      conditional: whens.size > 1,
      userInvolved: entries.some((entry) => entry.source === "user"),
    });
  }
  return out;
}

/** The chords a live record touches, with the commands answering them. */
export function liveChords(effective: EffectiveKeybinding[]): Map<string, EffectiveKeybinding[]> {
  const out = new Map<string, EffectiveKeybinding[]>();
  for (const entry of effective) {
    if (entry.unbound || !entry.key) continue;
    const list = out.get(entry.key) ?? [];
    list.push(entry);
    out.set(entry.key, list);
  }
  return out;
}

/** One command's live bindings, the user's first, then the defaults it kept. */
export function effectiveOfCommand(command: string, file: KeybindingsFile, catalog?: CommandInfo[]): EffectiveKeybinding[] {
  const target = removalTarget(command);
  const list = effectiveKeybindings(file, catalog);
  return list.filter((entry) => removalTarget(entry.command) === target);
}

// ---------------------------------------------------------------------------
// The rules Monaco registers
// ---------------------------------------------------------------------------

/** One `monaco.editor.addKeybindingRules` entry. */
export interface KeybindingRule {
  keybinding: number;
  /** `null` unbinds; a leading `-` removes one command's default at this chord. */
  command: string | null;
  commandArgs: Record<string, unknown> | null;
  when: string | null;
}

/**
 * The rules, in the order Monaco sees them: every entry of the user's record.
 *
 * A binding becomes a dynamic rule, and dynamic rules are registered at weight
 * 1000 — above every built-in (`KeybindingWeight` is 0 for the editor core, 60
 * for contributions) — so a user's shortcut wins. A removal keeps its `-command`
 * form, which the installed Monaco reads as "drop that command's default rule at
 * this chord".
 *
 * Nothing else is registered here, on purpose:
 *
 *  - Monaco's own defaults are already on the keyboard; a rule is only needed
 *    where the user's record speaks, and a removal is the one rule that can take
 *    a built-in away.
 *  - Pi Desk's commands (`pi.editor.save`, `pi.editor.find`) and the Markdown
 *    commands carry their chords on their registrations (`registerEditorCommands`,
 *    `registerMarkdownCommands`). Registering those chords as rules as well puts
 *    two rules of equal weight on one key, and the winner becomes the order the
 *    registrations happened to run in.
 */
export function keybindingRulesOf(file: KeybindingsFile): KeybindingRule[] {
  const rules: KeybindingRule[] = [];
  const seen = new Set<string>();
  for (const entries of Object.values(file)) {
    for (const entry of entries) {
      const number = keybindingOf(entry.key);
      if (number === null) continue;
      const rule: KeybindingRule = { keybinding: number, command: entry.command, commandArgs: entry.args ?? null, when: entry.when ?? null };
      const token = `${rule.keybinding}|${rule.command ?? ""}|${rule.when ?? ""}|${rule.commandArgs ? JSON.stringify(rule.commandArgs) : ""}`;
      if (seen.has(token)) continue;
      seen.add(token);
      rules.push(rule);
    }
  }
  return rules;
}
// ---------------------------------------------------------------------------
// The keybindings.json form
// ---------------------------------------------------------------------------

/**
 * The VS Code form of the user's record: one array of entries, in the order
 * Monaco registers them. Defaults are not written: the file is the user's, and a
 * default has no business in it.
 */
export function toKeybindingsJson(file: KeybindingsFile): string {
  const entries: KeybindingEntry[] = [];
  for (const list of Object.values(file)) for (const entry of list) entries.push(entry);
  const body = entries.map((entry) => {
    const parts = [`  {\n    "key": ${JSON.stringify(entry.key)},\n    "command": ${JSON.stringify(entry.command)}`];
    if (entry.when) parts.push(`    "when": ${JSON.stringify(entry.when)}`);
    if (entry.args && Object.keys(entry.args).length > 0) parts.push(`    "args": ${JSON.stringify(entry.args)}`);
    return `${parts.join(",\n")}\n  }`;
  });
  return body.length > 0 ? `[\n${body.join(",\n")}\n]\n` : "[]\n";
}

/**
 * The whole live list, defaults included, as a readable file. A user who wants to
 * start from the editor's real keys copies this one.
 */
export function fullKeybindingsJsonText(effective: EffectiveKeybinding[], platform: KeyboardPlatform): string {
  const lines = effective
    .slice()
    .sort((a, b) => a.command.localeCompare(b.command) || a.key.localeCompare(b.key))
    .map((entry) => {
      const label = entry.unbound ? "unbind" : (keybindingLabel(keybindingOf(entry.key), platform) ?? entry.key);
      const note = entry.source === "default" ? `  // default: ${entry.label}` : `  // set in Pi Desk: ${entry.label}`;
      return `  // ${label}\n  { "key": ${JSON.stringify(entry.key)}, "command": ${JSON.stringify(entry.command)}${entry.when ? `, "when": ${JSON.stringify(entry.when)}` : ""} }${note}`;
    });
  return lines.length > 0 ? `[\n${lines.join(",\n")}\n]\n` : "[]\n";
}

/** Read a `keybindings.json` array. Unparsable entries are named, not dropped. */
export function keybindingsFromJson(text: string): { file: KeybindingsFile; rejected: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`The JSON does not parse: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error("Expected an array of keybinding entries.");
  const file: KeybindingsFile = {};
  const rejected: string[] = [];
  parsed.forEach((raw, index) => {
    const { entry, error } = cleanEntry(raw);
    if (!entry) {
      const record = (raw ?? {}) as Record<string, unknown>;
      const command = typeof record.command === "string" ? record.command : "?";
      const key = typeof record.key === "string" ? record.key : "?";
      rejected.push(`#${index + 1} ${command} (${key}): ${error ?? "unusable entry"}`);
      return;
    }
    const bucket = removalTarget(entry.command);
    const list = file[bucket] ?? [];
    if (!list.some((existing) => existing.key === entry.key && (existing.when ?? null) === (entry.when ?? null))) list.push(entry);
    file[bucket] = list;
  });
  return { file, rejected };
}

/** A chord a reader typed, checked: the words, and the reason when it has none. */
export function checkChord(text: string): { chord: string | null; error: string | null; preview: string | null; keybinding: number | null } {
  const parsed = parseKeybinding(text);
  if (parsed.error) return { chord: null, error: parsed.error, preview: null, keybinding: null };
  const number = keybindingOf(parsed.chord);
  return {
    chord: parsed.chord,
    error: null,
    preview: number === null ? null : keybindingLabel(number, currentKeyboardPlatform()),
    keybinding: number,
  };
}

/** The platform of the keyboard this page is describing. */
export function currentKeyboardPlatform(): KeyboardPlatform {
  if (typeof navigator === "undefined") return "windows";
  const probe = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
  if (/mac|iphone|ipad|ipod/.test(probe)) return "mac";
  if (/linux|android/.test(probe)) return "linux";
  return "windows";
}

/** The Monaco version these defaults were read from, for the page's footnote. */
export const KEYBINDINGS_MONACO_VERSION = MONACO_VERSION;

/** A command's default chord, as the page reads it. */
export function defaultChordLabel(command: string, platform: KeyboardPlatform, catalog?: CommandInfo[]): string | null {
  const info = catalog ? catalog.find((candidate) => candidate.id === command) : commandInfo(command);
  const def = info?.defaults[0];
  if (!def) return null;
  const number = keybindingOf(def.key);
  return number === null ? def.key : keybindingLabel(number, platform);
}
