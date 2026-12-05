"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { AppCombobox } from "./AppCombobox";
import { AppSelect } from "./AppSelect";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigFooter,
  ConfigFooterStatus,
  ConfigNotice,
  ConfigPanelShell,
  ConfigScopeSwitch,
  ConfigSectionTitle,
  ConfigSidebar,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigSwitch,
} from "./SettingsUi";
import { EditorKeybindings } from "./EditorKeybindings";
import { EditorSettingsJson } from "./EditorSettingsJson";
import { MarkdownEditingSection } from "./MarkdownEditingSection";
import {
  EDITOR_ROW_SECTIONS,
  EDITOR_SETTINGS,
  editorDefaultsRecord,
  editorSettingsOfSection,
  labelFromId,
  type EditorSetting,
  type EditorSettingsScope,
  type EditorSettingValue,
} from "@/lib/editor/settings/catalog";
import { getLocalePlugin } from "@/lib/i18n/registry";
import { AUTO_SAVE_DEBOUNCE_MS } from "@/lib/editor/auto-save";
import {
  DEFAULT_EDITOR_AUTO_SAVE,
  readEditorAutoSave,
  subscribeEditorAutoSave,
  writeEditorAutoSave,
} from "@/lib/editor/auto-save-settings";
import {
  EDITOR_SETTINGS_CHANGED,
  globsWithLayers,
  languagesWithLayers,
  readEditorSettings,
  withValue,
  withoutValue,
  writeEditorSettings,
  type EditorLayerKind,
  type EditorSettingsFile,
} from "@/lib/editor/settings/store";

/** Every page of Settings › Editor: the option sections, and the pages of their own. */
type EditorPage = (typeof EDITOR_ROW_SECTIONS)[number] | "keybindings" | "json" | "markdown";

/** The quiet period the auto-save machine runs on, said in the row's own words. */
const AUTO_SAVE_SECONDS = AUTO_SAVE_DEBOUNCE_MS / 1000;

/**
 * The words a search for Pi Desk's own switches answers to.
 *
 * `files.autoSave` is the name VS Code's settings use, and `autosave` is what a
 * reader types when they do not remember that: the point is that a search lands
 * on the switch, whatever spelling the searcher brings.
 */
const AUTO_SAVE_SEARCH_TERMS = [
  "auto save", "auto-save", "autosave", "piweb.autosave", "files.autosave", "pi desk auto save",
];

/**
 * Settings › Editor.
 *
 * One entry in Settings, and everything the editor does lives under it: the
 * Monaco options in the sections on the left, and the keyboard and the raw JSON
 * beside them. That is the shape VS Code's own settings page has, and the reason
 * it is the right one here is search: a reader looking for "tab size" and a reader
 * looking for a shortcut are looking in one place.
 *
 * The rows are the installed Monaco's own options. `lib/editor/settings/catalog.ts`
 * reads the ids, the accepted values, the ranges and the defaults out of
 * `node_modules/monaco-editor`, and the generator refuses to ship an id Monaco's
 * source does not name — so the page cannot grow a control for a setting this
 * Monaco ignores, and a Monaco upgrade moves the list with it.
 *
 * A change is written and applied at once, with no Save button: the switches here
 * are the editor's live behaviour, and a page that shows one value while the
 * editor runs another is the bug. Three layers decide what an editor gets —
 * Global, a language, a file glob — and the scope switch above the rows says which
 * one this page is writing. A language or files layer stores only the keys it
 * sets; "Inherit" removes the key and the editor falls back to the layer beneath.
 */
export function EditorSettings({
  embedded = false,
  onClose,
}: {
  embedded?: boolean;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  // Optional keys (a row's name, an enum value's words) are looked up in the
  // message table directly: `t` warns in development for every key it has never
  // seen, and the 246 rows of this page would fill the console with the ones the
  // app is content to leave in English.
  const lookup = useCallback((key: string): string | null => (
    getLocalePlugin(locale)?.messages[key] ?? getLocalePlugin("en")?.messages[key] ?? null
  ), [locale]);
  const [file, setFile] = useState<EditorSettingsFile>(() => readEditorSettings());
  const [page, setPage] = useState<EditorPage>("general");
  const [scope, setScope] = useState<EditorSettingsScope>("global");
  const [languageName, setLanguageName] = useState("typescript");
  const [fileGlob, setFileGlob] = useState("*.md");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  // Pi Desk's own switch, kept outside the three-layer record (it is not a Monaco
  // id, so the record and the JSON page have no key for it). The page follows it
  // the way it follows the record: read once, and re-read whenever the store says
  // it moved — including a second window's write.
  const [autoSave, setAutoSave] = useState<boolean>(() => readEditorAutoSave());

  // The record is shared with every open editor and every window of this browser.
  useEffect(() => {
    const refresh = () => setFile(readEditorSettings());
    refresh();
    document.addEventListener(EDITOR_SETTINGS_CHANGED, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      document.removeEventListener(EDITOR_SETTINGS_CHANGED, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const layerKind: EditorLayerKind = scope === "global" ? "global" : scope === "language" ? "language" : "files";
  const layerName = scope === "global" ? null : scope === "language" ? languageName.trim() : fileGlob.trim();
  const canWrite = scope === "global" || (layerName !== null && layerName.length > 0);

  // The machine that does the writing asks the pref at the moment it decides, so a
  // flip needs nothing of the open editors. The watchers are the pages that show a
  // switch, and they must not keep showing the value that was true a click ago.
  useEffect(() => subscribeEditorAutoSave(() => setAutoSave(readEditorAutoSave())), []);

  const toggleAutoSave = useCallback((next: boolean) => {
    writeEditorAutoSave(next);
    setAutoSave(readEditorAutoSave());
    setNotice(next
      ? t("editor.autoSave.noticeOn", { seconds: AUTO_SAVE_SECONDS })
      : t("editor.autoSave.noticeOff"));
  }, [t]);

  const write = useCallback((id: string, value: EditorSettingValue) => {
    if (!canWrite) return;
    setFile((current) => {
      const next = withValue(current, layerKind, layerName, id, value);
      writeEditorSettings(next);
      return next;
    });
  }, [canWrite, layerKind, layerName]);

  const inherit = useCallback((id: string) => {
    if (!canWrite) return;
    setFile((current) => {
      const next = withoutValue(current, layerKind, layerName, id);
      writeEditorSettings(next);
      return next;
    });
  }, [canWrite, layerKind, layerName]);

  const restoreSection = useCallback(() => {
    if (!canWrite) return;
    const defaults = editorDefaultsRecord();
    setFile((current) => {
      let next = current;
      for (const setting of editorSettingsOfSection(page as (typeof EDITOR_ROW_SECTIONS)[number])) {
        const value = defaults[setting.id];
        if (value === undefined) continue;
        next = withValue(next, layerKind, layerName, setting.id, value);
      }
      writeEditorSettings(next);
      return next;
    });
    setNotice(t("editor.restoredSection", { section: sectionLabel(lookup, page) }));
  }, [canWrite, layerKind, layerName, page, t, lookup]);

  const trimmedQuery = query.trim().toLowerCase();
  const rows = useMemo(() => {
    if (page === "keybindings" || page === "json") return [];
    if (trimmedQuery) {
      const matched = EDITOR_SETTINGS.filter((setting) => (
        setting.id.toLowerCase().includes(trimmedQuery)
        || setting.label.toLowerCase().includes(trimmedQuery)
        || (setting.description ?? "").toLowerCase().includes(trimmedQuery)
      ));
      return [{ section: "search" as const, settings: matched }];
    }
    return [{ section: page, settings: editorSettingsOfSection(page as (typeof EDITOR_ROW_SECTIONS)[number]) }];
  }, [page, trimmedQuery]);

  const userCount = Object.keys(file.global).length
    + Object.values(file.language).reduce((sum, layer) => sum + Object.keys(layer).length, 0)
    + Object.values(file.files).reduce((sum, layer) => sum + Object.keys(layer).length, 0);

  // Pi Desk's own switches are rows of their own group, at the head of the section,
  // for the Global scope only: a language layer and a file glob have nothing to say
  // about whether the app writes the file at all. A search reaches the row whatever
  // spelling the searcher brings, because the switch is the answer a "save" search
  // is looking for and none of the Monaco rows is.
  const autoSaveTerms = useMemo(() => [
    ...AUTO_SAVE_SEARCH_TERMS,
    t("editor.autoSave.title").toLowerCase(),
  ], [t]);
  const showAutoSaveRow = scope === "global"
    && (page === "general"
      || (trimmedQuery.length > 0
        && autoSaveTerms.some((term) => term.includes(trimmedQuery) || trimmedQuery.includes(term))));

  const layerRows = (
    <>
      <div className="editor-layer-list">
        <div className="editor-layer-list-head">
          <span>{t("editor.layers.languages")}</span>
          <span className="editor-layer-list-note">{languagesWithLayers(file).length}</span>
        </div>
        {languagesWithLayers(file).length === 0 ? (
          <div className="editor-layer-empty">{t("editor.layers.noLanguages")}</div>
        ) : (
          <div className="editor-layer-chips">
            {languagesWithLayers(file).map((language) => (
              <button
                key={language}
                type="button"
                className="editor-layer-chip"
                onClick={() => {
                  setScope("language");
                  setLanguageName(language);
                }}
              >
                <code>{language}</code>
                <span className="editor-layer-chip-count">{Object.keys(file.language[language] ?? {}).length}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="editor-layer-list">
        <div className="editor-layer-list-head">
          <span>{t("editor.layers.files")}</span>
          <span className="editor-layer-list-note">{globsWithLayers(file).length}</span>
        </div>
        {globsWithLayers(file).length === 0 ? (
          <div className="editor-layer-empty">{t("editor.layers.noFiles")}</div>
        ) : (
          <div className="editor-layer-chips">
            {globsWithLayers(file).map((glob) => (
              <button
                key={glob}
                type="button"
                className="editor-layer-chip"
                onClick={() => {
                  setScope("file");
                  setFileGlob(glob);
                }}
              >
                <code>{glob}</code>
                <span className="editor-layer-chip-count">{Object.keys(file.files[glob] ?? {}).length}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );

  return (
    <ConfigPanelShell
      embedded={embedded}
      title={t("settings.editor")}
      closeLabel={t("editor.close")}
      onClose={onClose}
      width={1040}
    >
      <ConfigSplitView>
        <ConfigSidebar>
          <ConfigSidebarList>
            <ConfigSidebarGroupLabel>{t("editor.group.options")}</ConfigSidebarGroupLabel>
            {EDITOR_ROW_SECTIONS.map((section) => (
              <EditorPageRow
                key={section}
                active={page === section}
                label={sectionLabel(t, section)}
                count={editorSettingsOfSection(section).length}
                onClick={() => {
                  setPage(section);
                  setQuery("");
                  setNotice(null);
                }}
              />
            ))}
            <EditorPageRow
              active={page === "keybindings"}
              label={t("editor.page.keybindings")}
              onClick={() => {
                setPage("keybindings");
                setQuery("");
                setNotice(null);
              }}
            />
            <EditorPageRow
              active={page === "json"}
              label={t("editor.page.json")}
              onClick={() => {
                setPage("json");
                setQuery("");
                setNotice(null);
              }}
            />
            <EditorPageRow
              active={page === "markdown"}
              label={t("settings.markdown")}
              onClick={() => {
                setPage("markdown");
                setQuery("");
                setNotice(null);
              }}
            />
          </ConfigSidebarList>
        </ConfigSidebar>

        <ConfigDetail>
          {page === "keybindings" ? (
            <EditorKeybindings onOpenJson={() => setPage("json")} />
          ) : page === "json" ? (
            <EditorSettingsJson file={file} onApplied={(next) => setFile(next)} />
          ) : page === "markdown" ? (
            <MarkdownEditingSection />
          ) : (
            <>
              <ConfigDetailHeader>
                <ConfigDetailHeaderInfo>
                  <h3>{trimmedQuery ? t("editor.search.results") : sectionLabel(t, page)}</h3>
                  <p className="editor-section-hint">
                    {scope === "global"
                      ? t("editor.scope.hint.global")
                      : scope === "language"
                        ? t("editor.scope.hint.language", { language: layerName || "—" })
                        : t("editor.scope.hint.file", { glob: layerName || "—" })}
                  </p>
                </ConfigDetailHeaderInfo>
              </ConfigDetailHeader>

              <div className="editor-scope-bar">
                <ConfigScopeSwitch
                  value={scope}
                  label={t("editor.scope.label")}
                  size="small"
                  options={[
                    { value: "global", label: t("editor.scope.global") },
                    { value: "language", label: t("editor.scope.language") },
                    { value: "file", label: t("editor.scope.file") },
                  ]}
                  onChange={(next) => setScope(next)}
                />
                {scope === "language" ? (
                  <label className="editor-scope-name">
                    <span>{t("editor.scope.languageName")}</span>
                    {/* Free text with the app's own suggestion plate: a language Monaco
                        knows is the common case, and a language it does not is a layer
                        the user may still want to write. The browser's native datalist
                        popup is the one thing the app's menu rules forbid. */}
                    <AppCombobox
                      className="config-add-source-input"
                      value={languageName}
                      onValueChange={setLanguageName}
                      options={[...KNOWN_LANGUAGES, ...languagesWithLayers(file)]}
                      aria-label={t("editor.scope.languageName")}
                      placeholder="typescript"
                      spellCheck={false}
                    />
                  </label>
                ) : null}
                {scope === "file" ? (
                  <label className="editor-scope-name">
                    <span>{t("editor.scope.fileName")}</span>
                    <AppCombobox
                      className="config-add-source-input"
                      value={fileGlob}
                      onValueChange={setFileGlob}
                      options={["*.md", "*.json", "src/**/*.ts", "*.py", "docs/**", ...globsWithLayers(file)]}
                      aria-label={t("editor.scope.fileName")}
                      placeholder="*.md"
                      spellCheck={false}
                    />
                  </label>
                ) : null}
                <input
                  className="config-add-source-input editor-search"
                  type="search"
                  value={query}
                  placeholder={t("editor.search.placeholder")}
                  aria-label={t("editor.search.placeholder")}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>

              {!canWrite ? <ConfigNotice>{scope === "language" ? t("editor.scope.needLanguage") : t("editor.scope.needGlob")}</ConfigNotice> : null}

              {notice ? <ConfigNotice>{notice}</ConfigNotice> : null}

              <div className="editor-rows">
                {showAutoSaveRow ? (
                  <div className="editor-row-group">
                    <ConfigSectionTitle>{t("editor.group.piweb")}</ConfigSectionTitle>
                    <EditorAutoSaveRow
                      enabled={autoSave}
                      label={t("editor.autoSave.title")}
                      seconds={AUTO_SAVE_SECONDS}
                      onToggle={toggleAutoSave}
                    />
                  </div>
                ) : null}
                {rows.map((group) => (
                  <div key={group.section} className="editor-row-group">
                    {trimmedQuery ? <ConfigSectionTitle>{t("editor.search.results")} ({group.settings.length})</ConfigSectionTitle> : null}
                    {group.settings.length === 0 ? (
                      <div className="editor-layer-empty">{t("editor.search.empty")}</div>
                    ) : (
                      group.settings.map((setting) => (
                        <EditorSettingRow
                          key={setting.id}
                          setting={setting}
                          file={file}
                          scope={scope}
                          layerKind={layerKind}
                          layerName={layerName}
                          canWrite={canWrite}
                          onWrite={write}
                          onInherit={inherit}
                          label={settingLabel(lookup, setting)}
                          enumLabel={(setting, value) => enumLabel(lookup, setting, value)}
                        />
                      ))
                    )}
                  </div>
                ))}
              </div>

              {scope === "global" && !trimmedQuery ? layerRows : null}

              <ConfigFooter
                status={(
                  <ConfigFooterStatus summary={t("editor.footer.changed", { count: userCount })} />
                )}
              >
                <ConfigButton variant="secondary" onClick={restoreSection} disabled={!canWrite}>
                  {t("editor.restoreSection")}
                </ConfigButton>
              </ConfigFooter>
            </>
          )}
        </ConfigDetail>
      </ConfigSplitView>
    </ConfigPanelShell>
  );
}

function EditorPageRow({ active, label, count, onClick }: { active: boolean; label: string; count?: number; onClick: () => void }) {
  return (
    <ConfigSidebarItem active={active} onClick={onClick}>
      <ConfigSidebarText className="is-grow">{label}</ConfigSidebarText>
      {typeof count === "number" ? <span className="editor-page-count">{count}</span> : null}
    </ConfigSidebarItem>
  );
}

/**
 * One setting: the row's label, the control the value's type calls for, the
 * setting id (so a reader can find it in VS Code's docs, and paste it into the
 * JSON page), and what the installed Monaco ships.
 */
/** A row's name: the app's words for it when the locale has them, the id's own words when not. */
function settingLabel(lookup: (key: string) => string | null, setting: EditorSetting): string {
  return lookup(`editor.setting.${setting.key}`) ?? setting.label;
}

function EditorSettingRow({
  setting,
  file,
  scope,
  layerKind,
  layerName,
  canWrite,
  onWrite,
  onInherit,
  label,
  enumLabel,
}: {
  setting: EditorSetting;
  file: EditorSettingsFile;
  scope: EditorSettingsScope;
  layerKind: EditorLayerKind;
  layerName: string | null;
  canWrite: boolean;
  onWrite: (id: string, value: EditorSettingValue) => void;
  onInherit: (id: string) => void;
  label: string;
  enumLabel: (setting: EditorSetting, value: string) => string;
}) {
  const { t } = useI18n();
  const layer = layerKind === "global"
    ? file.global
    : layerKind === "language"
      ? (file.language[layerName ?? ""] ?? {})
      : (file.files[layerName ?? ""] ?? {});
  const set = setting.id in layer;
  const stored = layer[setting.id];
  const value = scope === "global" ? (stored ?? setting.default ?? "") : (stored ?? null);

  const control = () => {
    if (setting.control === "switch") {
      return (
        <ConfigSwitch
          checked={value === true}
          label={label}
          disabled={!canWrite}
          onChange={(next) => onWrite(setting.id, next)}
        />
      );
    }
    if (setting.control === "select" && setting.options) {
      const current = typeof value === "string" ? value : String(setting.default ?? setting.options[0] ?? "");
      return (
        <AppSelect
          value={current}
          aria-label={label}
          options={setting.options.map((option) => ({ value: option, label: enumLabel(setting, option) }))}
          onValueChange={(next) => onWrite(setting.id, next)}
        />
      );
    }
    const text = value === null || value === undefined
      ? ""
      : setting.control === "numbers"
        ? (Array.isArray(value) ? value.join(", ") : "")
        : String(value);
    return (
      <input
        className="config-add-source-input editor-number-input"
        type={setting.control === "number" ? "number" : "text"}
        value={text}
        min={setting.min ?? undefined}
        max={setting.max ?? undefined}
        step={setting.step > 0 && setting.step < 1 ? setting.step : setting.type === "number" ? 1 : undefined}
        disabled={!canWrite}
        aria-label={label}
        spellCheck={false}
        onChange={(event) => {
          const raw = event.target.value;
          if (setting.control === "number") {
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) onWrite(setting.id, parsed);
            return;
          }
          if (setting.control === "numbers") {
            onWrite(setting.id, raw.split(/[,\s]+/).map((part) => Number(part)).filter(Number.isFinite));
            return;
          }
          onWrite(setting.id, raw);
        }}
      />
    );
  };

  const caveat = setting.caveat === "languageService"
    ? t("editor.caveat.languageService")
    : setting.caveat === "screenReader"
      ? t("editor.caveat.screenReader")
      : null;
  const monacoDefaultLabel = setting.default === null
    ? t("editor.default.automatic")
    : formatValue(setting.monacoDefault);

  return (
    <div className={`editor-setting-row${set ? " is-set" : ""}`}>
      <div className="editor-setting-main">
        <span className="editor-setting-label">{label}</span>
        <code className="editor-setting-id" title={t("editor.settingIdHint")}>{setting.id}</code>
        {setting.description ? <span className="editor-setting-description">{setting.description}</span> : null}
        {caveat ? <span className="editor-setting-caveat">{caveat}</span> : null}
        <span className="editor-setting-default">
          {t("editor.default.monaco", { value: monacoDefaultLabel })}
          {setting.default !== null ? t("editor.default.piweb", { value: formatValue(setting.default) }) : ""}
        </span>
      </div>
      <div className="editor-setting-control">
        {control()}
        {scope !== "global" && set ? (
          <button type="button" className="editor-inherit-button" onClick={() => onInherit(setting.id)}>
            {t("editor.inherit")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Pi Desk's own switch, in the row shape every other setting on this page has.
 *
 * It is not a Monaco option, and the row says so where a reader looks for the id:
 * `files.autoSave` is the name VS Code's settings carry, and a reader who types it
 * into the JSON page here gets nothing, because this app's editor owns the writing
 * itself — `lib/editor/auto-save.ts` is the machine, and this switch is its on/off.
 */
function EditorAutoSaveRow({
  enabled,
  label,
  seconds,
  onToggle,
}: {
  enabled: boolean;
  label: string;
  seconds: number;
  onToggle: (next: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={`editor-setting-row${enabled === DEFAULT_EDITOR_AUTO_SAVE ? "" : " is-set"}`}>
      <div className="editor-setting-main">
        <span className="editor-setting-label">{label}</span>
        <code className="editor-setting-id" title={t("editor.autoSave.idHint")}>piWeb.autoSave</code>
        <span className="editor-setting-description">{t("editor.autoSave.description", { seconds })}</span>
        <span className="editor-setting-default">
          {t("editor.default.monaco", { value: "—" })}
          {t("editor.default.piweb", { value: formatValue(DEFAULT_EDITOR_AUTO_SAVE) })}
        </span>
      </div>
      <div className="editor-setting-control">
        <ConfigSwitch checked={enabled} label={label} onChange={onToggle} />
      </div>
    </div>
  );
}

const KNOWN_LANGUAGES = [
  "typescript", "typescriptreact", "javascript", "javascriptreact", "html", "css", "scss", "less",
  "json", "jsonc", "markdown", "yaml", "xml", "php", "python", "java", "c", "cpp", "csharp", "go",
  "rust", "ruby", "sql", "shell", "powershell", "plaintext", "dockerfile", "ini", "toml", "lua", "perl", "swift", "kotlin", "objective-c", "graphql", "vb", "pug", "razor", "restructuredtext", "sb", "bicep", "fsharp",
];

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (Array.isArray(value)) return value.length === 0 ? "—" : value.map((item) => formatValue(item)).join(", ");
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * An enum value's words. Monaco documents a few of its options (`renderWhitespace`,
 * `cursorBlinking`) with a sentence per value; those are shown, and the rest keep
 * Monaco's own spelling because a value like `wordWrapColumn` is the word the
 * documentation and the JSON file both use.
 */
function enumLabel(lookup: (key: string) => string | null, setting: EditorSetting, value: string): string {
  const translated = lookup(`editor.value.${setting.key}.${value}`);
  if (translated) return translated;
  const described = setting.optionDescriptions?.[setting.options?.indexOf(value) ?? -1];
  if (described && typeof described === "string" && described.trim().length > 0) return `${value} — ${described}`;
  return value;
}

function sectionLabel(lookup: (key: string) => string | null, page: EditorPage): string {
  return lookup(`editor.section.${page}`) ?? labelFromId(page);
}
