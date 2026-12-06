"use client";

// Fork-owned: the file header's **one** view control (2026-12, by request).
//
// The header used to close with a strip of four glyph tabs — Source, Preview, Diff, Edit —
// and a narrow panel paid for them by losing the controls in front of the strip. The four
// are now one button at the row's rightmost spot: the current view's **glyph**, a small caret
// beside it, and the list of the views this file has in a menu under the button. Choosing a
// row moves the button's glyph to that view, so the row says what is on screen without the
// four boxes.
//
// The button paints **no words** (2026-12, by request): `File Mode` is its accessible name
// and `File view mode` its tooltip, and the list's rows carry the words of every view. The
// word is kept in the DOM and painted nowhere, the way the row's other glyph controls keep
// theirs (`.file-viewer-mode-label`).
//
// The button wears no plate of its own (`.file-viewer-mode-menu` in the theme sheet): the
// strip filled every tab, and a row of four filled boxes read as four controls. Its ground
// is the header's page at rest, the row's hover plate under the pointer, the accent ink
// while its list is open — the language the row's other switches already speak.
//
// The list is the app's own surface: `.app-menu` rows through `AppPopoverMenu`, portalled to
// the document so the panel's `overflow: hidden` cannot cut it, with `useAnchoredMenu`'s
// placement, outside-click and Escape and `useMenuNavigation`'s arrows. A raw `<select>`
// would be the operating system's popup in the middle of this toolbar, wearing none of these
// tokens — which is why the app has this menu instead.

import { useMemo } from "react";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { AppPopoverMenu, type AppPopoverMenuItem } from "./AppPopoverMenu";
import { FileViewModeIcon, type FileViewModeGlyph } from "./FileViewModeIcons";

/** The caret beside the glyph: this button opens a list (2026-12, by request). */
function CaretDownIcon() {
  return (
    <svg
      className="file-viewer-mode-menu-caret"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export interface FileViewModeOption {
  /** The view the row picks, and the glyph it draws — one key, because the views are the glyphs. */
  mode: FileViewModeGlyph;
  /** The row's words: `Source`, `Preview`, `Diff`, `Edit`. */
  label: string;
  /** The row's tooltip, when the words are not the whole news (the diff names what is compared). */
  title?: string;
}

interface Props {
  /** The views this file has. A `.ts` file offers no Preview; a deleted file offers only Diff. */
  modes: readonly FileViewModeOption[];
  /** The view on screen. The button's leading glyph is this view's mark. */
  current: FileViewModeGlyph;
  onSelect: (mode: FileViewModeGlyph) => void;
  /** The button's accessible name, kept in the DOM and never painted (`File Mode`). */
  label: string;
  /** The button's tooltip and the list's accessible name. */
  title: string;
  /**
   * Asked as the list **opens**, before it is placed: the caller re-checks what this file
   * has, because the rows are read from the state that check updates (2026-01, by request).
   *
   * The list is a question the reader is asking now — "what can I see of this file?" — and
   * the answer computed when they last asked is stale. `Diff` is one of the rows only while
   * some record says the file changed, and a tab opened on a clean file keeps that answer
   * while the file moves underneath it: the reader edits it, the agent writes it, another
   * window writes it, and the click opened a list with no `Diff` row on a file the
   * repository calls modified. The click is the moment the ask is made, so the click asks.
   */
  onOpen?: () => void;
}

/**
 * The header's File Mode button and its menu of views.
 *
 * The caller owns which views exist (`displayModes` in `FileViewer`) and what the choice
 * means (the tab's restored state, the panel's scroll, the editor's mount); this component
 * only asks.
 */
export function FileViewModeMenu({ modes, current, onSelect, label, title, onOpen }: Props) {
  const menu = useAnchoredMenu({ minWidth: 208, maxHeight: 320 });
  const items = useMemo<AppPopoverMenuItem[]>(
    () => modes.map((option) => ({
      id: option.mode,
      label: option.label,
      title: option.title,
      icon: <FileViewModeIcon mode={option.mode} />,
      checked: option.mode === current,
      onSelect: () => onSelect(option.mode),
    })),
    [modes, current, onSelect],
  );

  return (
    <>
      <button
        type="button"
        data-mode={current}
        className={`file-viewer-mode-button file-viewer-mode-menu${menu.open ? " is-active" : ""}`}
        onClick={(event) => {
          // Opening, never closing: the press that shuts the list asks for nothing.
          // The check lands after the list is painted, and `modes` re-renders its rows.
          if (!menu.open) onOpen?.();
          menu.toggle(event.currentTarget);
        }}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        title={title}
        aria-label={title}
      >
        {/* The current view's glyph, so the button says what is on screen, and the caret that
            says it opens. No word is painted (2026-12, by request): the glyph is `aria-hidden`,
            the button is named by `aria-label`, and the word lives on in
            `.file-viewer-mode-label` — present for the screen reader, clipped to a box, drawn
            nowhere, exactly as the row's other glyph controls keep theirs. */}
        <FileViewModeIcon mode={current} />
        <span className="file-viewer-mode-label">{label}</span>
        <CaretDownIcon />
      </button>
      {menu.mounted && menu.pos ? (
        <AppPopoverMenu
          menuRef={menu.menuRef}
          pos={menu.pos}
          label={title}
          items={items}
          closing={menu.closing}
          onClose={menu.close}
          width={menu.width}
          maxHeight={menu.maxHeight}
        />
      ) : null}
    </>
  );
}
