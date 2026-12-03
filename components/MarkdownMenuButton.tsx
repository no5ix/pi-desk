"use client";

// Fork-owned: the Markdown command menu.
//
// Markdown All in One is a set of *commands*, and a command the reader cannot see
// is a command that does not exist. The extension in VS Code gets away with only
// the palette and the keys because its palette is one keystroke away; here the
// editor is a panel in a chat app, so the commands are gathered into one menu on
// the file's header, next to the viewer's own controls, and every row carries the
// chord that does the same thing.
//
// The menu draws no behaviour of its own. It is a list of command ids, and each
// row's label, chord and action are read from the registry the keybindings are
// registered from (`lib/editor/markdown/commands.ts`), so a row cannot drift from
// the key, and a command added once appears in the menu once.
//
// The rows run the *editor's* commands through the editor's handle: the change
// lands in the editor's own undo stack, one step per row, and the click leaves the
// caret where the command put it.

import { AppPopoverMenu, type AppPopoverMenuItem } from "./AppPopoverMenu";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { useI18n } from "@/hooks/useI18n";
import { MARKDOWN_COMMANDS } from "@/lib/editor/markdown/commands";
import { chordLabel } from "@/lib/editor/markdown/keybindings";
import { useMarkdownSettings } from "@/hooks/useMarkdownSettings";

/** A glyph, drawn the app's way: lucide paths, 24 grid, stroke in the current ink. */
function Glyph({ paths, size = 15 }: { paths: readonly string[]; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}

/**
 * One glyph per command, in the order the menu lists them.
 *
 * The keys are command ids: a row whose id has no glyph here is drawn without one,
 * so a new command cannot silently inherit the wrong picture.
 */
const ICONS: Record<string, readonly string[]> = {
  "pi.markdown.toggleBold": ["M6 4h8a4 4 0 0 1 0 8H6z", "M6 12h9a4 4 0 0 1 0 8H6z"],
  "pi.markdown.toggleItalic": ["M19 4h-9", "M14 20H5", "M15 4L9 20"],
  "pi.markdown.toggleStrikethrough": ["M16 4H9a3 3 0 0 0-2.8 4", "M14 12a4 4 0 0 1 0 8H6", "M3 12h18"],
  "pi.markdown.toggleCodeSpan": ["m16 18 6-6-6-6", "M8 6l-6 6 6 6"],
  "pi.markdown.toggleCodeBlock": ["M4 4h16v16H4z", "m10 10-2 2 2 2", "M14 10l2 2-2 2"],
  "pi.markdown.heading.cycle": ["M6 4v16", "M18 4v16", "M6 12h12"],
  "pi.markdown.blockquote": ["M5 5v14", "M10 7h10", "M10 12h10", "M10 17h6"],
  "pi.markdown.horizontalRule": ["M3 12h18", "M7 7h10", "M7 17h10"],
  "pi.markdown.math": ["M7 4h10", "M9 4 5 20", "M8 13h7", "m12 10 5 10"],
  "pi.markdown.list.toggleBulleted": ["M9 6h12", "M9 12h12", "M9 18h12", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
  "pi.markdown.list.toggleNumbered": ["M10 6h11", "M10 12h11", "M10 18h11", "M4 6h1v4", "M4 10h2l-2 4h2", "M4 16h2v2H4v2h2"],
  "pi.markdown.task.toggle": ["m3 5 2 2 4-4", "M11 6h10", "m3 17 2 2 4-4", "M11 18h10"],
  "pi.markdown.list.indent": ["M3 6h18", "M9 12h12", "M9 18h12", "m3 15 3-3-3-3"],
  // The item's own prefix, carried onto a line of its own: a line broken inside a row,
  // drawn as the row with a line of its own under it.
  "pi.markdown.list.insertLine": ["M3 6h18", "M3 12h18", "M3 18h12", "m17 15 3 3 3-3"],
  "pi.markdown.list.outdent": ["M3 6h18", "M9 12h12", "M9 18h12", "m6 12-3 3 3 3"],
  "pi.markdown.link": [
    "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
    "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  ],
  "pi.markdown.image": ["M3 5h18v14H3z", "m3 15 5-5 4 4 3-3 6 6", "M8 10h.01"],
  "pi.markdown.table.format": ["M3 5h18v14H3z", "M3 10h18", "M9 5v14"],
  "pi.markdown.toc.create": ["M4 5h16", "M8 12h12", "M8 19h12", "M4 12h.01", "M4 19h.01"],
  "pi.markdown.toc.update": ["M4 5h16", "M8 12h12", "M8 19h12", "M20 12a5 5 0 0 1-9 3", "M20 8v4h-4"],
};

/**
 * The menu's order, in the groups a reader reads them in: the text, then the
 * blocks, then the lists, then the links, then the document-wide commands. A
 * section is a separator in the menu, not a heading: the rows are few, and the
 * groups are the punctuation.
 */
const SECTIONS: readonly (readonly string[])[] = [
  ["pi.markdown.toggleBold", "pi.markdown.toggleItalic", "pi.markdown.toggleStrikethrough", "pi.markdown.toggleCodeSpan", "pi.markdown.toggleCodeBlock"],
  ["pi.markdown.heading.cycle", "pi.markdown.blockquote", "pi.markdown.horizontalRule", "pi.markdown.math"],
  ["pi.markdown.list.toggleBulleted", "pi.markdown.list.toggleNumbered", "pi.markdown.task.toggle", "pi.markdown.list.insertLine", "pi.markdown.list.indent", "pi.markdown.list.outdent"],
  ["pi.markdown.link", "pi.markdown.image"],
  ["pi.markdown.table.format", "pi.markdown.toc.create", "pi.markdown.toc.update"],
];

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform ?? "";
  const uaData = (navigator as { userAgentData?: { platform?: string } }).userAgentData;
  return /Mac|iPhone|iPad|iPod/i.test(`${platform}${uaData?.platform ?? ""}`);
}

interface Props {
  /** Runs one registry command in the editor this header belongs to. */
  run: (id: string) => void;
  disabled?: boolean;
  /** The header's own button family, so the button matches its neighbours. */
  className?: string;
}

/**
 * The Markdown menu: one header button, one card of commands.
 *
 * The button is icon-only because it sits in a header that carries the file's name,
 * its mode switch and its actions, and a word there would be one more label competing
 * with the file's own. The rows carry the words.
 */
export function MarkdownMenuButton({ run, disabled = false, className }: Props) {
  const { t } = useI18n();
  const menu = useAnchoredMenu({ minWidth: 268 });
  const settings = useMarkdownSettings();
  const isMac = isMacPlatform();
  // The master switch is the feature's: with it off, the keys are not registered,
  // so a menu that offered the rows would offer rows that do nothing.
  if (!settings.enabled) return null;

  const items: AppPopoverMenuItem[] = [];
  for (const [index, section] of SECTIONS.entries()) {
    if (index > 0) items.push({ id: `section-${index}`, label: "", separator: true });
    for (const id of section) {
      const command = MARKDOWN_COMMANDS.find((entry) => entry.id === id);
      if (!command) continue;
      const chords = command.keybindings ?? [];
      items.push({
        id,
        label: t(command.titleKey),
        // The row's words and the row's key are the registry's, in the same record
        // the keybindings are registered from: a row cannot name a key that does
        // something else.
        hint: chords.length ? chords.map((keys) => chordLabel(keys, isMac)).join(", ") : undefined,
        icon: ICONS[id] ? <Glyph paths={ICONS[id]} /> : undefined,
        disabled,
        onSelect: () => {
          menu.close();
          run(id);
        },
      });
    }
  }

  return (
    <>
      <button
        type="button"
        className={`file-workbench-icon-button markdown-menu-button${className ? ` ${className}` : ""}`}
        data-testid="markdown-menu-button"
        title={t("markdown.menu.title")}
        aria-label={t("markdown.menu.title")}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        disabled={disabled}
        onClick={(event) => menu.toggle(event.currentTarget)}
        onContextMenu={(event) => {
          // The button answers its own right-click with its own card: the same list,
          // under the pointer, and the browser's menu has nothing to say about Markdown.
          event.preventDefault();
          menu.toggle(event.currentTarget);
        }}
      >
        <Glyph paths={["M4 4h16v16H4z", "M7 16V9l3 3 3-3v7", "M17 9v6", "m14 12 3 3 3-3"]} size={14} />
        <Glyph paths={["m6 9 6 6 6-6"]} size={11} />
      </button>
      {menu.mounted && menu.pos ? (
        <AppPopoverMenu
          menuRef={menu.menuRef}
          pos={menu.pos}
          closing={menu.closing}
          label={t("markdown.menu.title")}
          items={items}
          width={menu.width}
          maxHeight={menu.maxHeight}
          onClose={menu.close}
        />
      ) : null}
    </>
  );
}
