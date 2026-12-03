"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  loadMarkdownSettings,
  saveMarkdownSettings,
  type MarkdownEditingSettings,
} from "@/lib/editor/markdown/config";
import { AppSelect } from "./AppSelect";
import { ConfigSwitch } from "./SettingsUi";

/**
 * Settings › General › Markdown.
 *
 * Every switch here is a keybinding: the editor registers its Markdown commands
 * per switch, so turning one off takes the key back to the editor. That is why a
 * change is written and applied at once (no Save button) and why the master
 * switch removes every command, palette entry and shortcut at once.
 *
 * The values are this browser's, in localStorage, like the rest of the app's
 * preferences.
 */
export function MarkdownEditingSection() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<MarkdownEditingSettings>(() => loadMarkdownSettings());

  const update = (patch: Partial<MarkdownEditingSettings>) => {
    setSettings(saveMarkdownSettings(patch));
  };

  const choice = (
    label: string,
    value: string,
    options: readonly { value: string; label: string }[],
    onPick: (value: string) => void,
  ) => (
    <div className="settings-chat-option settings-markdown-choice">
      <span>{label}</span>
      <AppSelect
        value={value}
        options={options}
        aria-label={label}
        onValueChange={onPick}
      />
    </div>
  );

  const toggle = (
    label: string,
    checked: boolean,
    onChange: (enabled: boolean) => void,
    hint?: string,
  ) => (
    <div className="settings-chat-option settings-chat-switch-option">
      <span>
        {label}
        {hint ? <span className="settings-option-hint settings-markdown-hint">{hint}</span> : null}
      </span>
      <ConfigSwitch checked={checked} label={label} onChange={onChange} />
    </div>
  );

  return (
    <section className="settings-general-section settings-markdown-section">
      <h3 className="settings-general-heading">{t("settings.markdown")}</h3>
      <div className="settings-chat-options settings-markdown-options">
        {toggle(
          t("settings.markdownEnabled"),
          settings.enabled,
          (enabled) => update({ enabled }),
          t("settings.markdownEnabledHint"),
        )}
        {toggle(t("settings.markdownListContinuation"), settings.listContinuation, (enabled) => update({ listContinuation: enabled }))}
        {/* A phone's thumb hits Enter in the middle of a line, where a desktop's hand
            hits it at the end of one. Off by default, the phone writes the item's own
            prefix on a new line (the desktop's Shift+Enter) and never a new item; a
            precise pointer is never asked about this switch and always continues. */}
        {toggle(
          t("settings.markdownPhoneListContinuation"),
          settings.phoneListContinuation,
          (enabled) => update({ phoneListContinuation: enabled }),
          t("settings.markdownPhoneListContinuationHint"),
        )}
        {toggle(t("settings.markdownAutoRenumber"), settings.autoRenumber, (enabled) => update({ autoRenumber: enabled }))}
        {toggle(t("settings.markdownPasteAsLink"), settings.pasteAsLink, (enabled) => update({ pasteAsLink: enabled }), t("settings.markdownPasteAsLinkHint"))}
        {toggle(t("settings.markdownTableFormatter"), settings.tableFormatterEnabled, (enabled) => update({ tableFormatterEnabled: enabled }))}
        {toggle(t("settings.markdownTableDelimiterNoPadding"), settings.tableDelimiterRowNoPadding, (enabled) => update({ tableDelimiterRowNoPadding: enabled }))}
        {toggle(t("settings.markdownTocUpdateOnSave"), settings.tocUpdateOnSave, (enabled) => update({ tocUpdateOnSave: enabled }), t("settings.markdownTocUpdateOnSaveHint"))}
        {toggle(t("settings.markdownShortcuts"), settings.shortcutsEnabled, (enabled) => update({ shortcutsEnabled: enabled }), t("settings.markdownShortcutsHint"))}
        {choice(
          t("settings.markdownOrderedListMarker"),
          settings.orderedListMarker,
          [
            { value: "ordered", label: t("settings.markdownMarkerOrdered") },
            { value: "one", label: t("settings.markdownMarkerOne") },
          ],
          (value) => update({ orderedListMarker: value === "one" ? "one" : "ordered" }),
        )}
        {choice(
          t("settings.markdownListIndentation"),
          settings.listIndentationSize,
          [
            { value: "adaptive", label: t("settings.markdownIndentAdaptive") },
            { value: "tabSize", label: t("settings.markdownIndentTabSize") },
          ],
          (value) => update({ listIndentationSize: value === "tabSize" ? "tabSize" : "adaptive" }),
        )}
        {choice(
          t("settings.markdownBoldIndicator"),
          settings.boldIndicator,
          [
            { value: "**", label: "**text**" },
            { value: "__", label: "__text__" },
          ],
          (value) => update({ boldIndicator: value === "__" ? "__" : "**" }),
        )}
        {choice(
          t("settings.markdownItalicIndicator"),
          settings.italicIndicator,
          [
            { value: "*", label: "*text*" },
            { value: "_", label: "_text_" },
          ],
          (value) => update({ italicIndicator: value === "_" ? "_" : "*" }),
        )}
        {choice(
          t("settings.markdownTocSlugifyMode"),
          settings.tocSlugifyMode,
          [
            { value: "github", label: "GitHub" },
            { value: "gitlab", label: "GitLab" },
            { value: "gitea", label: "Gitea" },
            { value: "vscode", label: "Visual Studio Code" },
            { value: "azureDevops", label: "Azure DevOps" },
            { value: "bitbucket-cloud", label: "Bitbucket Cloud" },
          ],
          (value) => update({ tocSlugifyMode: value as MarkdownEditingSettings["tocSlugifyMode"] }),
        )}
      </div>
    </section>
  );
}
