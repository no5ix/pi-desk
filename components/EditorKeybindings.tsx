"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getLocalePlugin } from "@/lib/i18n/registry";
import {
  ConfigButton,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigEmptyState,
  ConfigFooter,
  ConfigFooterStatus,
  ConfigNotice,
  ConfigScopeSwitch,
  ConfigSectionTitle,
} from "./SettingsUi";
import {
  EDITOR_KEYBINDINGS_CHANGED,
  KEYBINDINGS_MONACO_VERSION,
  checkChord,
  commandCatalog,
  currentKeyboardPlatform,
  effectiveKeybindings,
  isRemoval,
  keybindingConflicts,
  readKeybindings,
  removalTarget,
  rowKeys,
  toKeybindingsJson,
  withCommandReset,
  withKeybinding,
  withOnlyChord,
  withUnboundChord,
  writeKeybindings,
  type CommandInfo,
  type EffectiveKeybinding,
  type KeybindingsFile,
} from "@/lib/editor/settings/keybindings";
import { keybindingLabel, keybindingOf, type KeyboardPlatform } from "@/lib/editor/settings/keys";

/**
 * Settings › Editor › Keyboard Shortcuts.
 *
 * The list is the editor's real keyboard: every command the installed Monaco
 * registers, the commands Pi Desk adds, the Markdown layer's commands, and the
 * chord each one answers. The defaults are not typed into this app — they are
 * read out of `node_modules/monaco-editor` by `scripts/generate-monaco-keys.mjs`,
 * with the `when` clause and the source file beside them, so the page says what
 * this Monaco does, not what a previous version did.
 *
 * A row can be rekeyed, unbound (the chord is silenced, the command stays in the
 * palette) and reset. Searching covers the command's name, its id, and the chord
 * itself, because a reader arrives with one of the three.
 *
 * The keys are written in the words VS Code's `keybindings.json` uses, with
 * `mod` meaning **⌘ on macOS and Ctrl on Windows and Linux** — the one spelling
 * that means the same gesture everywhere. The platform switch under the search
 * box shows how a binding reads on another keyboard, and an entry is one entry:
 * `mod+s` needs no per-platform pair, because `mod` is the platform.
 *
 * A conflict is named where it is made. Two commands answering one chord is a
 * conflict; a pair of Monaco's own defaults that share a chord (its accessibility
 * and `altIsNotBound` families) is a fact about the editor, and the page keeps
 * them in a strip of their own so the user's list stays the actionable part.
 */
export function EditorKeybindings({ onOpenJson }: { onOpenJson: () => void }) {
  const { t, locale } = useI18n();
  const lookup = useCallback((key: string): string | null => (
    getLocalePlugin(locale)?.messages[key] ?? getLocalePlugin("en")?.messages[key] ?? null
  ), [locale]);

  const [bindings, setBindings] = useState<KeybindingsFile>(() => readKeybindings());
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "user" | "conflict" | "unbound">("all");
  const [platform, setPlatform] = useState<KeyboardPlatform>(() => currentKeyboardPlatform());
  const [recording, setRecording] = useState<{ command: string; when: string | null; replace: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // The record lives in localStorage with the rest of the app's preferences, and a
  // second window's change (or the JSON page's write) has to land on this page's rows.
  useEffect(() => {
    const refresh = () => setBindings(readKeybindings());
    document.addEventListener(EDITOR_KEYBINDINGS_CHANGED, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      document.removeEventListener(EDITOR_KEYBINDINGS_CHANGED, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const catalog = useMemo(() => commandCatalog(), []);
  const labelFor = useCallback((entry: { command: string; label: string; labelKey: string | null }): string => {
    const target = removalTarget(entry.command);
    if (entry.labelKey) return lookup(entry.labelKey) ?? entry.label;
    if (target.startsWith("pi.")) return lookup(`editor.command.${target}`) ?? entry.label;
    return entry.label;
  }, [lookup]);

  const effective = useMemo(() => effectiveKeybindings(bindings, catalog), [bindings, catalog]);
  const conflicts = useMemo(() => keybindingConflicts(effective), [effective]);
  const userEntries = useMemo(() => effective.filter((entry) => entry.source === "user"), [effective]);
  const userConflicts = useMemo(
    () => [...conflicts.entries()].filter(([, info]) => info.userInvolved),
    [conflicts],
  );
  const builtInOverlaps = useMemo(
    () => [...conflicts.entries()].filter(([, info]) => !info.userInvolved && !info.conditional),
    [conflicts],
  );

  const commit = useCallback((next: KeybindingsFile, message: string | null = null): void => {
    writeKeybindings(next);
    setBindings(next);
    setNotice(message);
  }, []);

  const rows = useMemo(() => {
    const text = query.trim().toLowerCase();
    const matches = (entry: EffectiveKeybinding, info?: CommandInfo): boolean => {
      if (filter === "user" && entry.source !== "user") return false;
      if (filter === "conflict" && !conflicts.has(entry.key)) return false;
      if (filter === "unbound" && !(info && info.defaults.length === 0 && !isRemoval(entry))) return false;
      if (!text) return true;
      return (
        labelFor(entry).toLowerCase().includes(text)
        || entry.command.toLowerCase().includes(text)
        || entry.key.toLowerCase().includes(text)
        || (entry.when ?? "").toLowerCase().includes(text)
      );
    };
    const withInfo = effective.map((entry) => ({
      entry,
      info: catalog.find((candidate) => candidate.id === removalTarget(entry.command)),
    }));
    const listed = withInfo.filter(({ entry, info }) => matches(entry, info));
    // Unfiltered: the user's entries first, then the commands the palette knows,
    // in the order a reader scans a list of names.
    const chosen = text ? listed : listed.sort((a, b) => (
      (a.entry.source === "user" ? 0 : 1) - (b.entry.source === "user" ? 0 : 1)
      || labelFor(a.entry).localeCompare(labelFor(b.entry))
    ));
    // The key is the binding the row shows, and the data layer hands the list its
    // keys: a row whose triple repeats is the same binding listed twice, which React
    // cannot key (and may drop).
    const keys = rowKeys(chosen.map(({ entry }) => entry));
    return chosen.map((row, index) => ({ ...row, key: keys[index] }));
  }, [effective, catalog, conflicts, filter, query, labelFor]);

  /**
   * Write the recorded chord. A row the user already wrote is *changed*: the old
   * chord is dropped, because a reader who pressed "Change" expects the key they
   * typed to be the key, not an extra one. A command that had no chord of theirs
   * gains one, and a command's other chords stay — that is VS Code's model, where
   * only a `-command` entry takes a default away.
   */
  const save = (command: string, when: string | null, chord: string, replace: boolean): void => {
    const taken = conflicts.get(chord);
    const others = taken ? taken.entries.filter((entry) => removalTarget(entry.command) !== removalTarget(command)) : [];
    if (others.length > 0 && !isRemoval({ command })) {
      const names = others.map((entry) => labelFor(entry)).join(t("editor.keybindings.conflictJoin"));
      setNotice(t("editor.keybindings.conflictSaved", { key: label(chord, platform), commands: names }));
    } else {
      setNotice(t("editor.keybindings.saved", { key: label(chord, platform), command: labelFor({ command, label: command, labelKey: null }) }));
    }
    const entry = { key: chord, command, when, args: null };
    commit(replace ? withOnlyChord(bindings, entry) : withKeybinding(bindings, entry));
    setRecording(null);
  };

  const unbind = (command: string, chord: string, when: string | null): void => {
    commit(
      withUnboundChord(bindings, command, chord, when),
      t("editor.keybindings.unboundNotice", { key: label(chord, platform), command: labelFor({ command, label: command, labelKey: null }) }),
    );
    setRecording(null);
  };

  const reset = (command: string): void => {
    commit(withCommandReset(bindings, command), t("editor.keybindings.resetNotice", { command: labelFor({ command, label: command, labelKey: null }) }));
  };

  const exportJson = async (): Promise<void> => {
    const text = toKeybindingsJson(bindings);
    try {
      await navigator.clipboard.writeText(text);
      setNotice(t("editor.keybindings.copied"));
    } catch {
      setNotice(t("editor.keybindings.copyFailed"));
    }
  };

  return (
    <>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <h3>{t("editor.page.keybindings")}</h3>
          <p className="editor-section-hint">
            {t("editor.keybindings.hint", {
              commands: catalog.length,
              defaults: effective.filter((entry) => entry.source === "default").length,
              version: KEYBINDINGS_MONACO_VERSION,
            })}
          </p>
        </ConfigDetailHeaderInfo>
      </ConfigDetailHeader>

      <div className="editor-kb-toolbar">
        <input
          ref={searchRef}
          className="config-add-source-input editor-search"
          type="search"
          value={query}
          placeholder={t("editor.keybindings.search")}
          aria-label={t("editor.keybindings.search")}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ConfigScopeSwitch
          value={filter}
          size="small"
          label={t("editor.keybindings.filter")}
          options={[
            { value: "all", label: t("editor.keybindings.filter.all") },
            { value: "user", label: t("editor.keybindings.filter.user") },
            { value: "conflict", label: t("editor.keybindings.filter.conflict") },
            { value: "unbound", label: t("editor.keybindings.filter.unbound") },
          ]}
          onChange={(next) => setFilter(next)}
        />
        <ConfigScopeSwitch
          value={platform}
          size="small"
          label={t("editor.keybindings.platform")}
          options={[
            { value: "mac", label: "macOS" },
            { value: "windows", label: "Windows" },
            { value: "linux", label: "Linux" },
          ]}
          onChange={(next) => setPlatform(next)}
        />
      </div>

      <div className="editor-key-explainer">
        <span>{t("editor.keybindings.mod")}</span>
        <code>{platform === "mac" ? "⌘" : "Ctrl"}</code>
        <span>{t("editor.keybindings.ctrl")}</span>
        <code>{platform === "mac" ? "⌃" : platform === "windows" ? "Win" : "Super"}</code>
        <span>{t("editor.keybindings.chord")}</span>
        <code>mod+k mod+s</code>
      </div>

      {/* A conflict is news, so it is said above the rows, in the page's own notice: the
          count, then the keys that carry more than one of *your* shortcuts. Monaco's own
          multi-command keys are named too, and said for what they are. */}
      {userConflicts.length > 0 ? (
        <ConfigNotice>
          <span className="editor-notice-body">
            {t("editor.keybindings.conflicts", { count: userConflicts.length })}{" "}
            {userConflicts.slice(0, 8).map(([chord, info]) => (
              <span key={chord} className="editor-notice-item">
                <code>{label(chord, platform)}</code>{" "}
                {info.entries.map((entry) => labelFor(entry)).join(t("editor.keybindings.conflictJoin"))}
                {info.conditional ? <em> {t("editor.keybindings.conditional")}</em> : null}
              </span>
            ))}
          </span>
        </ConfigNotice>
      ) : null}

      {builtInOverlaps.length > 0 ? (
        <ConfigNotice>
          {t("editor.keybindings.builtInOverlaps", { count: builtInOverlaps.length })}{" "}
          {t("editor.keybindings.builtInOverlapsHint")}
        </ConfigNotice>
      ) : null}

      {notice ? <ConfigNotice>{notice}</ConfigNotice> : null}

      {recording ? (
        <ChordRecorder
          command={recording.command}
          commandLabel={labelFor({ command: recording.command, label: recording.command, labelKey: null })}
          platform={platform}
          onCancel={() => {
            setRecording(null);
            setNotice(null);
          }}
          onSave={(chord) => save(recording.command, recording.when, chord, recording.replace)}
          onUnbind={(chord) => unbind(recording.command, chord, recording.when)}
        />
      ) : null}

      <div className="editor-kb-list">
        {rows.length === 0 ? (
          <ConfigEmptyState>{t("editor.keybindings.empty")}</ConfigEmptyState>
        ) : (
          rows.map(({ entry, key }) => (
            <div key={key} className={`editor-kb-row${entry.source === "user" ? " is-user" : ""}`}>
              <div className="editor-kb-main">
                <span className="editor-kb-command">
                  {labelFor(entry)}
                  {entry.unbound ? <span className="editor-kb-unbound">{t("editor.keybindings.unboundTag")}</span> : null}
                </span>
                <code className="editor-setting-id">{entry.command}</code>
                {entry.when ? <code className="editor-kb-when" title={t("editor.keybindings.whenHint")}>{entry.when}</code> : null}
              </div>
              <div className="editor-kb-key">
                <kbd>{entry.unbound ? t("editor.keybindings.noKey") : label(entry.key, platform)}</kbd>
                {entry.source === "user" ? (
                  <span className="editor-kb-source">{t("editor.keybindings.yours")}</span>
                ) : (
                  <span className="editor-kb-source is-default">
                    {entry.kind === "markdown" ? t("editor.keybindings.fromMarkdown") : entry.kind === "pi-desk" ? t("editor.keybindings.fromPiDesk") : t("editor.keybindings.default")}
                  </span>
                )}
                {conflicts.has(entry.key) && !entry.unbound ? (
                  <span className="editor-kb-conflict">{t("editor.keybindings.conflictMark")}</span>
                ) : null}
              </div>
              <div className="editor-kb-actions">
                {recording?.command === entry.command && recording.when === entry.when ? (
                  <ConfigButton variant="secondary" size="small" onClick={() => setRecording(null)}>
                    {t("editor.keybindings.cancel")}
                  </ConfigButton>
                ) : (
                  <ConfigButton
                    variant="secondary"
                    size="small"
                    onClick={() => setRecording({ command: removalTarget(entry.command), when: entry.when, replace: entry.source === "user" })}
                  >
                    {entry.source === "user" ? t("editor.keybindings.rebind") : t("editor.keybindings.add")}
                  </ConfigButton>
                )}
                {!entry.unbound ? (
                  <ConfigButton
                    variant="ghost"
                    size="small"
                    onClick={() => unbind(removalTarget(entry.command), entry.key, entry.when)}
                  >
                    {t("editor.keybindings.unbind")}
                  </ConfigButton>
                ) : null}
                {entry.source === "user" ? (
                  <ConfigButton variant="ghost" size="small" onClick={() => reset(removalTarget(entry.command))}>
                    {t("editor.keybindings.reset")}
                  </ConfigButton>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {filter === "unbound" && query.trim() === "" ? (
        <ConfigSectionTitle>{t("editor.keybindings.unboundHint")}</ConfigSectionTitle>
      ) : null}

      <ConfigFooter
        status={(
          <ConfigFooterStatus
            summary={t("editor.keybindings.footer", { user: userEntries.length, commands: catalog.length })}
            details={userConflicts.map(([chord, info]) => `${label(chord, platform)} — ${info.entries.map((entry) => labelFor(entry)).join(t("editor.keybindings.conflictJoin"))}`)}
          />
        )}
      >
        <ConfigButton variant="secondary" onClick={exportJson}>
          {t("editor.keybindings.export")}
        </ConfigButton>
        <ConfigButton variant="secondary" onClick={onOpenJson}>
          {t("editor.keybindings.openJson")}
        </ConfigButton>
      </ConfigFooter>
    </>
  );
}

/**
 * The chord recorder.
 *
 * It listens on the page, not the editor, and it prevents the keystroke: a
 * recorder that let Ctrl+S through would save the file while the reader was
 * naming a key. A bare modifier is shown as pending, so the reader sees the
 * chords forming. After the first chord the panel waits: another key makes a
 * two-chord shortcut (`mod+k mod+s`), Enter ends it — which is how a reader
 * discovers the option, and the way the editor's own chord families work.
 */
function ChordRecorder({
  command,
  commandLabel,
  platform,
  onCancel,
  onSave,
  onUnbind,
}: {
  command: string;
  commandLabel: string;
  platform: KeyboardPlatform;
  onCancel: () => void;
  onSave: (chord: string) => void;
  onUnbind: (chord: string) => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState<string[]>([]);
  const [chords, setChords] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const current = [...chords, ...(pending.length > 0 && chords.length < 2 ? [pending.join("+")] : [])].join(chords.length > 0 ? " " : "");

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      const text = pending.length > 0 ? [...chords, pending.join("+")].join(" ") : chords.join(" ");
      const check = checkChord(text);
      if (check.chord) onSave(check.chord);
      else setProblem(check.error ?? t("editor.keybindings.recorder.empty"));
      return;
    }
    if (event.key === "Backspace") {
      setProblem(null);
      if (pending.length > 0) setPending([]);
      else if (chords.length > 0) setChords(chords.slice(0, -1));
      return;
    }
    const keyWord = keyWordOf(event);
    const modifiers = modifierWordsOf(event, platform);
    if (!keyWord) {
      // A bare modifier: the reader is still pressing the chord, so show it forming.
      if (modifiers.length > 0) setPending(modifiers);
      return;
    }
    const typed = [...new Set([...pending, keyWord])].join("+");
    const check = checkChord(typed);
    if (!check.chord) {
      setProblem(`${typed}: ${check.error ?? t("editor.keybindings.recorder.empty")}`);
      return;
    }
    setProblem(null);
    setPending([]);
    if (chords.length === 0) {
      // The first chord stays open: a second key turns it into a sequence, which is
      // how the editor's own `mod+k …` families work, and how a reader finds that out.
      setChords([check.chord]);
      return;
    }
    const joined = [...chords, check.chord].join(" ");
    const full = checkChord(joined);
    if (full.error) setProblem(`${joined}: ${full.error}`);
    else onSave(full.chord ?? joined);
  };

  return (
    <div
      ref={panelRef}
      className="editor-recorder"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      role="group"
      aria-label={t("editor.keybindings.recorder", { command: commandLabel })}
    >
      <div className="editor-recorder-head">
        <span>{t("editor.keybindings.recorderTitle", { command: commandLabel })}</span>
        <code className="editor-setting-id">{command}</code>
      </div>
      <div className="editor-recorder-key">
        <kbd>{current || t("editor.keybindings.recorder.press")}</kbd>
        {chords.length === 1 && pending.length === 0 ? (
          <span className="editor-recorder-wait">{t("editor.keybindings.recorder.wait")}</span>
        ) : null}
      </div>
      {current ? <div className="editor-recorder-preview">{label(current, platform)}</div> : null}
      {problem ? <div className="editor-recorder-problem">{problem}</div> : null}
      <div className="editor-recorder-actions">
        <span className="editor-recorder-hint">{t("editor.keybindings.recorder.hint")}</span>
        {chords.length > 0 ? (
          <ConfigButton variant="secondary" size="small" onClick={() => {
            const text = pending.length > 0 ? [...chords, pending.join("+")].join(" ") : chords.join(" ");
            const check = checkChord(text);
            if (check.chord) onSave(check.chord);
            else setProblem(check.error ?? t("editor.keybindings.recorder.empty"));
          }}>
            {t("editor.keybindings.recorder.save")}
          </ConfigButton>
        ) : null}
        {chords.length > 0 ? (
          <ConfigButton variant="ghost" size="small" onClick={() => {
            const check = checkChord(chords[0] ?? "");
            if (check.chord) onUnbind(check.chord);
          }}>
            {t("editor.keybindings.recorder.unbind")}
          </ConfigButton>
        ) : null}
        <ConfigButton variant="ghost" size="small" onClick={onCancel}>
          {t("editor.keybindings.cancel")}
        </ConfigButton>
      </div>
    </div>
  );
}

/**
 * A keystroke's modifiers, in the record's words. `mod` is Monaco's `CtrlCmd`:
 * ⌘ on macOS, Ctrl on Windows and Linux. `ctrl` is the literal Control key
 * everywhere (⌃ on a Mac, the Windows key on Windows, Super on Linux) — the pair
 * is why one entry serves every platform.
 */
export function modifierWordsOf(event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }, platform: KeyboardPlatform): string[] {
  const words: string[] = [];
  if (platform === "mac") {
    if (event.ctrlKey) words.push("ctrl");
    if (event.altKey) words.push("alt");
    if (event.shiftKey) words.push("shift");
    if (event.metaKey) words.push("mod");
  } else {
    if (event.ctrlKey) words.push("mod");
    if (event.metaKey) words.push("ctrl");
    if (event.altKey) words.push("alt");
    if (event.shiftKey) words.push("shift");
  }
  return words;
}

/**
 * The key's word, from `KeyboardEvent.code` — the physical key, which is what a
 * binding is written against. `event.key` would give the layout's glyph, so a
 * binding on a French keyboard would name `&` where the key is `7`.
 */
export function keyWordOf(event: { code: string; key: string }): string | null {
  const code = event.code;
  if (!code) return null;
  if (/^(Shift|Control|Alt|Meta)Left$|^(Shift|Control|Alt|Meta)Right$|^AltGraph$/.test(code)) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.toLowerCase();
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
  if (/^Arrow(Above|Below|Left|Right|Up|Down)$/.test(code)) return code.slice(5).toLowerCase();
  const named: Record<string, string> = {
    Semicolon: ";",
    Equal: "=",
    Comma: ",",
    Minus: "-",
    Period: ".",
    Slash: "/",
    Backquote: "`",
    BracketLeft: "[",
    Backslash: "\\",
    BracketRight: "]",
    Quote: "'",
    IntlBackslash: "\\",
    IntlRo: "\\",
    Space: "space",
    Enter: "enter",
    NumpadEnter: "numpadenter",
    Escape: "escape",
    Tab: "tab",
    Spacebar: "space",
    Backspace: "backspace",
    Delete: "delete",
    Insert: "insert",
    Home: "home",
    End: "end",
    PageUp: "pageup",
    PageDown: "pagedown",
    CapsLock: "capslock",
    ScrollLock: "scrolllock",
    PrintScreen: "printscroll",
    AudioVolumeUp: "volumedown",
    ContextMenu: "contextmenu",
  };
  if (named[code]) return named[code]!;
  if (/^AudioVolume(Up|Down|Mute)$/.test(code)) return code.replace("AudioVolume", "volume").toLowerCase();
  if (/^Media(Ahead|Back|Next|Play|Stop|TrackNext|TrackPrevious)$/.test(code)) return code.slice(5).toLowerCase();
  // A key with no `code` this Monaco names: fall back to the glyph, and let the
  // parser say so if the glyph is not a bindable key.
  if (event.key.length === 1) return event.key.toLowerCase();
  return event.key.toLowerCase();
}

/** A chord, as a person reads it on this platform. */
function label(chord: string, platform: KeyboardPlatform): string {
  const number = keybindingOf(chord);
  if (number === null) return chord;
  return keybindingLabel(number, platform) ?? chord;
}
