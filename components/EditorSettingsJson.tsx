"use client";

import { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  ConfigButton,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigFooter,
  ConfigFooterStatus,
  ConfigScopeSwitch,
  ConfigSectionTitle,
} from "./SettingsUi";
import {
  fromFlatJson,
  settingsJsonText,
  userSettingsJsonText,
  writeEditorSettings,
  type EditorSettingsFile,
} from "@/lib/editor/settings/store";
import {
  EDITOR_KEYBINDINGS_CHANGED,
  fullKeybindingsJsonText,
  keybindingsFromJson,
  currentKeyboardPlatform,
  effectiveKeybindings,
  readKeybindings,
  toKeybindingsJson,
  writeKeybindings,
  type KeybindingsFile,
} from "@/lib/editor/settings/keybindings";

/**
 * Settings › Editor › JSON.
 *
 * The same record the switches write, in the file form VS Code uses, so the two
 * pages are two views of one thing and never two sources of truth:
 *
 * ```json
 * {
 *   "editor.tabSize": 2,
 *   "[typescript]": { "editor.tabSize": 4 },
 *   "*.md": { "editor.wordWrap": "on" }
 * }
 * ```
 *
 * Writing JSON is the fast way in for a reader who knows the setting ids, and the
 * way to move a set of settings between machines. An id the installed Monaco does
 * not have is named on the way in and dropped — the record cannot accumulate
 * settings this editor ignores, which is the same rule the switches follow.
 *
 * The keyboard record is on this page too, in the array form
 * `keybindings.json` uses. "Copy the full list" writes every live binding,
 * Monaco's defaults included, which is the file to start from when a machine
 * should end up with this editor's keyboard.
 */
export function EditorSettingsJson({
  file,
  onApplied,
}: {
  file: EditorSettingsFile;
  onApplied: (file: EditorSettingsFile) => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<"settings" | "keybindings">("settings");
  const [kind, setKind] = useState<"all" | "user">("user");
  const [text, setText] = useState<string>(() => settingsJsonText(file));
  const [bindingsText, setBindingsText] = useState<string>(() => toKeybindingsJson(readKeybindings()));
  const [notice, setNotice] = useState<{ tone: "warning" | "default"; summary: string; details: string[] } | null>(null);

  const settingsText = useMemo(() => (kind === "all" ? settingsJsonText(file) : userSettingsJsonText(file)), [file, kind]);
  // The keyboard record is the app's own, not the settings record this component is
  // handed, so it is read here and kept in state: the change event (this window's apply,
  // the shortcuts page, a second window) refreshes the shown text.
  const [bindings, setBindings] = useState<KeybindingsFile>(() => readKeybindings());
  useEffect(() => {
    const refresh = () => setBindings(readKeybindings());
    document.addEventListener(EDITOR_KEYBINDINGS_CHANGED, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      document.removeEventListener(EDITOR_KEYBINDINGS_CHANGED, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  const keybindingsText = useMemo(() => toKeybindingsJson(bindings), [bindings]);

  const applySettings = (): void => {
    try {
      const { file: next, unknownIds, unknownScopes } = fromFlatJson(text);
      writeEditorSettings(next);
      onApplied(next);
      setNotice(unknownIds.length > 0 || unknownScopes.length > 0
        ? {
            tone: "warning",
            summary: t("editor.json.appliedWithWarnings"),
            details: [
              ...unknownIds.map((id) => t("editor.json.unknownId", { id })),
              ...unknownScopes.map((scope) => t("editor.json.unknownScope", { scope })),
            ],
          }
        : { tone: "default", summary: t("editor.json.applied"), details: [] });
    } catch (error) {
      setNotice({ tone: "warning", summary: (error as Error).message, details: [] });
    }
  };

  const applyKeybindings = (): void => {
    try {
      const { file: next, rejected } = keybindingsFromJson(bindingsText);
      writeKeybindings(next);
      setBindings(next);
      setNotice(rejected.length > 0
        ? { tone: "warning", summary: t("editor.json.keysAppliedWithWarnings", { count: rejected.length }), details: rejected }
        : { tone: "default", summary: t("editor.json.keysApplied"), details: [] });
    } catch (error) {
      setNotice({ tone: "warning", summary: (error as Error).message, details: [] });
    }
  };

  const copy = async (value: string, message: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice({ tone: "default", summary: message, details: [] });
    } catch {
      setNotice({ tone: "warning", summary: t("editor.json.copyFailed"), details: [] });
    }
  };

  const full = (): string => fullKeybindingsJsonText(effectiveKeybindings(readKeybindings()), currentKeyboardPlatform());

  return (
    <>
      <ConfigDetailHeader>
        <ConfigDetailHeaderInfo>
          <h3>{t("editor.page.json")}</h3>
          <p className="editor-section-hint">
            {view === "settings" ? t("editor.json.settingsHint") : t("editor.json.keysHint")}
          </p>
        </ConfigDetailHeaderInfo>
      </ConfigDetailHeader>

      <div className="editor-kb-toolbar">
        <ConfigScopeSwitch
          value={view}
          size="small"
          label={t("editor.json.view")}
          options={[
            { value: "settings", label: t("editor.json.view.settings") },
            { value: "keybindings", label: t("editor.json.view.keys") },
          ]}
          onChange={(next) => setView(next)}
        />
        {view === "settings" ? (
          <ConfigScopeSwitch
            value={kind}
            size="small"
            label={t("editor.json.kind")}
            options={[
              { value: "user", label: t("editor.json.kind.user") },
              { value: "all", label: t("editor.json.kind.all") },
            ]}
            onChange={(next) => setKind(next)}
          />
        ) : null}
      </div>

      {view === "settings" ? (
        <>
          <ConfigSectionTitle>{t("editor.json.current")}</ConfigSectionTitle>
          <pre className="editor-json-read">{settingsText}</pre>
          <ConfigSectionTitle>{t("editor.json.edit")}</ConfigSectionTitle>
          <textarea
            className="config-add-source-input is-multiline editor-json-edit"
            value={text}
            spellCheck={false}
            aria-label={t("editor.json.edit")}
            onChange={(event) => setText(event.target.value)}
          />
        </>
      ) : (
        <>
          <ConfigSectionTitle>{t("editor.json.keysCurrent")}</ConfigSectionTitle>
          <pre className="editor-json-read">{keybindingsText}</pre>
          <ConfigSectionTitle>{t("editor.json.edit")}</ConfigSectionTitle>
          <textarea
            className="config-add-source-input is-multiline editor-json-edit"
            value={bindingsText}
            spellCheck={false}
            aria-label={t("editor.json.edit")}
            onChange={(event) => setBindingsText(event.target.value)}
          />
        </>
      )}

      <ConfigFooter
        status={(
          // The apply's answer is the footer's news: the plain line when the record took,
          // the refused entries as a list a reader can open (a tooltip is unreadable on a
          // touch screen, which is why ConfigFooterStatus takes details at all).
          notice
            ? <ConfigFooterStatus summary={notice.summary} tone={notice.tone} details={notice.details} />
            : (
              <ConfigFooterStatus
                summary={view === "settings"
                  ? t("editor.json.status.settings", { count: Object.keys(file.global).length })
                  : t("editor.json.status.keys")}
              />
            )
        )}
      >
        <ConfigButton
          variant="secondary"
          onClick={() => copy(view === "settings" ? settingsText : keybindingsText, t("editor.json.copied"))}
        >
          {t("editor.json.copy")}
        </ConfigButton>
        {view === "keybindings" ? (
          <ConfigButton variant="secondary" onClick={() => setBindingsText(full())}>
            {t("editor.json.copyFull")}
          </ConfigButton>
        ) : null}
        <ConfigButton variant="primary" onClick={view === "settings" ? applySettings : applyKeybindings}>
          {t("editor.json.apply")}
        </ConfigButton>
      </ConfigFooter>
    </>
  );
}
