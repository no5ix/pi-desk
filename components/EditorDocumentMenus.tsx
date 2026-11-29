"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { popClass } from "@/hooks/usePopTransition";
import { useI18n } from "@/hooks/useI18n";
import { INDENT_SIZES, indentLabel, sameIndent, type IndentSetting } from "@/lib/editor/document-settings";

/**
 * The header's two document menus: the syntax a document is read in, and the way it
 * indents.
 *
 * Both are **per document**, and the header is the only place a reader can say so:
 * the panel shows one file at a time, so a setting that lived on the editor would be
 * one setting for every file that passes through it. Each row hands the choice to the
 * shell, which stores it on the tab and hands it back the next time that tab is on
 * screen.
 *
 * Neither menu writes the file. The language row changes how the bytes are coloured;
 * the indentation rows change the tab stop the editor uses. Only the two "Convert"
 * rows and "Trim Trailing Whitespace" put words in the buffer, and they arrive as one
 * undoable edit the reader can take back.
 *
 * The surface is the app's own: `.app-menu`, portalled to the document, the same
 * rows, states and keys as every other anchored menu (see `AppPopoverMenu`). A raw
 * `<select>` would be the operating system's popup in the middle of this toolbar,
 * wearing none of these tokens — which is the reason the app has `AppSelect` and this
 * menu instead.
 */

export interface EditorLanguageOption {
  id: string;
  label: string;
}

/** The glyph the language row carries: a globe and a letterform, the pair editors use. */
function LanguageIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17" />
      <path d="M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.3-3.6-8.5S9.6 5.9 12 3.5Z" />
    </svg>
  );
}

/** The glyph the indentation row carries: lines that start further in. */
function IndentIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h16" />
      <path d="M10 12h10" />
      <path d="M10 18h10" />
      <path d="M4 15.5 6.5 12 4 8.5" />
    </svg>
  );
}

interface MenuButtonProps {
  /** The button's tooltip: what the control is, and what it currently says. */
  title: string;
  className?: string;
  disabled?: boolean;
}

function useDocumentMenu() {
  const menu = useAnchoredMenu({ minWidth: 252, maxHeight: 380 });
  return menu;
}

/**
 * The syntax menu: a filter box and Monaco's languages.
 *
 * The list is Monaco's registry, so an id the menu offers is an id the editor can be
 * told. The filter exists because the list is long — a reader looking for "Docker"
 * should type four letters, not scroll eighty rows — and it matches the id as well as
 * the display name, because the id is what a file's extension implies and what a
 * reader reads in a message.
 */
export function LanguageMenuButton({
  languages,
  current,
  onSelect,
  title,
  loading = false,
  onOpen,
  disabled = false,
}: MenuButtonProps & {
  languages: EditorLanguageOption[];
  current: string;
  onSelect: (language: string) => void;
  /** The registry is being read: the list is on its way, and the panel says so. */
  loading?: boolean;
  /** The row was clicked: the caller starts the read of the language list. */
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const menu = useDocumentMenu();
  const [query, setQuery] = useState("");
  const filterRef = useRef<HTMLInputElement | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu.open) {
      // The filter is part of opening the menu, not a field the reader leaves behind:
      // next time it opens, the list is the whole list.
      setQuery("");
      return;
    }
    // The box is focused on the frame the portal exists in, so the first keystroke
    // after the click lands in it.
    const id = window.requestAnimationFrame(() => filterRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [menu.open]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return languages;
    return languages.filter((language) => (
      language.label.toLowerCase().includes(needle) || language.id.toLowerCase().includes(needle)
    ));
  }, [languages, query]);

  useMenuNavigation(menu.open, rowsRef, menu.close);

  return (
    <>
      <button
        type="button"
        className={`file-viewer-mode-button file-viewer-document-menu${menu.open ? " is-active" : ""}`}
        onClick={(event) => {
          onOpen?.();
          menu.toggle(event.currentTarget);
        }}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        title={title}
        aria-label={title}
        disabled={disabled}
      >
        <LanguageIcon />
      </button>
      {menu.mounted && menu.pos ? createPortal(
        <div
          ref={menu.menuRef}
          className={`native-popover app-menu app-popover-menu editor-document-menu${popClass(menu.closing)}`}
          role="menu"
          aria-label={t("editor.languageMenu")}
          style={{ top: menu.pos.top, left: menu.pos.left, width: menu.width }}
        >
          <input
            ref={filterRef}
            type="search"
            className="editor-document-menu-filter"
            placeholder={t("editor.languageSearch")}
            aria-label={t("editor.languageSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            // Escape closes the menu, not the browser's search field's own clear.
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                menu.close();
              }
            }}
          />
          <div ref={rowsRef} className="editor-document-menu-rows">
            {filtered.length === 0 ? (
              <div className="editor-document-menu-empty">
                {loading ? t("i18n.loading") : t("editor.languageNone")}
              </div>
            ) : filtered.map((language) => (
              <button
                key={language.id}
                type="button"
                role="menuitemradio"
                aria-checked={language.id === current}
                className="app-popover-menu-item"
                onClick={() => {
                  menu.close();
                  onSelect(language.id);
                }}
              >
                <span className="app-popover-menu-label">{language.label}</span>
                {language.id === current ? <span className="app-popover-menu-hint">✓</span> : null}
              </button>
            ))}
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/**
 * The indentation menu, in the shape the reader asked for: the two kinds, the widths,
 * detection, and the conversions named apart from the settings.
 *
 * The settings rows change how the editor indents from here on. The conversion rows
 * change the document, as one edit, because re-indenting a file is a decision about the
 * file and not about how it is displayed. The rows say which of the two they are, so a
 * click on "Indent Using Tab" never silently rewrites a four-space file.
 */
export function IndentMenuButton({
  current,
  detected,
  onIndentChange,
  onDetectIndent,
  onConvert,
  onTrimTrailing,
  title,
  disabled = false,
}: MenuButtonProps & {
  /** The setting on screen, or null when it is the file's own detected shape. */
  current: IndentSetting | null;
  /** The file's own shape, shown so the difference between the two is visible. */
  detected: IndentSetting | null;
  onIndentChange: (setting: IndentSetting) => void;
  onDetectIndent: () => void;
  onConvert: (kind: IndentSetting["kind"]) => void;
  onTrimTrailing: () => void;
}) {
  const { t } = useI18n();
  const menu = useDocumentMenu();
  const rowsRef = useRef<HTMLDivElement | null>(null);
  useMenuNavigation(menu.open, rowsRef, menu.close);

  const row = (
    id: string,
    label: string,
    onClick: () => void,
    options: { checked?: boolean; hint?: string; title?: string } = {},
  ) => (
    <button
      key={id}
      type="button"
      role={options.checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={options.checked}
      className="app-popover-menu-item"
      title={options.title}
      onClick={() => {
        menu.close();
        onClick();
      }}
    >
      <span className="app-popover-menu-label">{label}</span>
      {options.hint ? <span className="app-popover-menu-hint">{options.hint}</span> : null}
      {options.checked ? <span className="app-popover-menu-hint">✓</span> : null}
    </button>
  );

  return (
    <>
      <button
        type="button"
        className={`file-viewer-mode-button file-viewer-document-menu${menu.open ? " is-active" : ""}`}
        onClick={(event) => menu.toggle(event.currentTarget)}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        title={title}
        aria-label={title}
        disabled={disabled}
      >
        <IndentIcon />
      </button>
      {menu.mounted && menu.pos ? createPortal(
        <div
          ref={menu.menuRef}
          className={`native-popover app-menu app-popover-menu editor-document-menu${popClass(menu.closing)}`}
          role="menu"
          aria-label={t("editor.indentMenu")}
          style={{ top: menu.pos.top, left: menu.pos.left, width: menu.width }}
        >
          <div ref={rowsRef} className="editor-document-menu-rows">
            {row("spaces", t("editor.indentSpaces"), () => onIndentChange({ kind: "spaces", size: current?.size ?? 4 }), {
              checked: current?.kind === "spaces",
              title: t("editor.indentSpacesTitle"),
            })}
            {row("tabs", t("editor.indentTabs"), () => onIndentChange({ kind: "tabs", size: current?.size ?? 4 }), {
              checked: current?.kind === "tabs",
              title: t("editor.indentTabsTitle"),
            })}
            <div className="composer-menu-heading">{t("editor.indentSizes")}</div>
            {INDENT_SIZES.map((size) => row(`size-${size}`, String(size),
              () => onIndentChange({ kind: current?.kind ?? "spaces", size }),
              { checked: (current?.size ?? detected?.size) === size }))}
            <div className="app-menu-separator" role="separator" />
            {row("detect", t("editor.indentDetect"), onDetectIndent, {
              checked: current === null,
              title: detected
                ? t("editor.indentDetected", { setting: indentLabel(detected) })
                : t("editor.indentDetectTitle"),
            })}
            <div className="app-menu-separator" role="separator" />
            {row("convert-spaces", t("editor.indentConvertSpaces"), () => onConvert("spaces"))}
            {row("convert-tabs", t("editor.indentConvertTabs"), () => onConvert("tabs"))}
            {row("trim", t("editor.indentTrim"), onTrimTrailing)}
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/** The tooltip the indentation row carries: the setting, and who chose it. */
export function indentMenuTitle(
  t: (key: string, params?: Record<string, string | number>) => string,
  current: IndentSetting | null,
  detected: IndentSetting | null,
): string {
  if (current) return t("editor.indentCurrent", { setting: indentLabel(current) });
  return t(detected
    ? "editor.indentDetected"
    : "editor.indentMenu", { setting: detected ? indentLabel(detected) : "" });
}

export { sameIndent };
