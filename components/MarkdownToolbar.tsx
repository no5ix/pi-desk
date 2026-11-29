"use client";

// Fork-owned: the Markdown editing toolbar.
//
// Markdown All in One is a set of *commands*, and a command the reader cannot see
// is a command that does not exist. The extension in VS Code gets away with only
// the palette and the keys because its palette is one keystroke away; here the
// editor is a panel in a chat app, so the row above a Markdown buffer shows what
// the buffer can do, and every button carries its chord in its tooltip.
//
// The row draws nothing itself: it is a list of command ids, and the command's own
// title and keybindings are what it shows (`lib/editor/markdown/commands.ts`). One
// source for the label, the chord and the behaviour, so a row cannot drift from the
// key that does the same thing.
//
// The buttons are the *editor's* commands, run through the editor's handle: the
// change lands in the editor's own undo stack, one step per button, and a click
// keeps the caret where the command put it.

import { useI18n } from "@/hooks/useI18n";
import { chordLabel } from "@/lib/editor/markdown/keybindings";
import { useMarkdownSettings } from "@/hooks/useMarkdownSettings";
import { MARKDOWN_COMMANDS } from "@/lib/editor/markdown/commands";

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

/** The row's groups, in the order a reader reaches for them: ink, blocks, lists, inserts. */
const GROUPS: readonly (readonly string[])[] = [
  ["pi.markdown.toggleBold", "pi.markdown.toggleItalic", "pi.markdown.toggleStrikethrough", "pi.markdown.toggleCodeSpan"],
  ["pi.markdown.heading.cycle", "pi.markdown.blockquote", "pi.markdown.horizontalRule", "pi.markdown.toggleCodeBlock", "pi.markdown.math"],
  ["pi.markdown.list.toggleBulleted", "pi.markdown.list.toggleNumbered", "pi.markdown.task.toggle", "pi.markdown.list.indent", "pi.markdown.list.outdent"],
  ["pi.markdown.link", "pi.markdown.image", "pi.markdown.table.format", "pi.markdown.toc.create", "pi.markdown.toc.update"],
];

/** The command list, by id: the row looks its label, chord and behaviour up there. */
const COMMANDS = new Map(MARKDOWN_COMMANDS.map((command) => [command.id, command]));

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  // `userAgentData` is the only non-deprecated hint, and the platform string is
  // enough: the chords spell Cmd on a Mac and Ctrl everywhere else.
  return /Mac|iPhone|iPad/i.test(navigator.platform ?? navigator.userAgent ?? "");
}

export function MarkdownToolbar({ onCommand }: { onCommand: (id: string) => void }) {
  const { t } = useI18n();
  const settings = useMarkdownSettings();
  // The master switch is the whole feature: with it off the row has nothing to
  // offer, and the editor is a plain text editor again.
  if (!settings.enabled) return null;
  const isMac = isMacPlatform();

  return (
    <div className="markdown-editor-toolbar" role="toolbar" aria-label={t("markdown.toolbar")}>
      {GROUPS.map((group, index) => (
        <div className="markdown-toolbar-group" key={group.join("+")} data-group={index}>
          {group.map((id) => {
            const command = COMMANDS.get(id);
            if (!command) return null;
            const label = t(command.titleKey);
            const chords = command.keybindings ?? [];
            const chord = chords.length > 0
              ? chords.map((keys) => chordLabel(keys, isMac)).join(", ")
              : null;
            return (
              <button
                key={command.id}
                type="button"
                className="markdown-toolbar-button"
                aria-label={chord ? `${label} (${chord})` : label}
                title={chord ? `${label}  ${chord}` : label}
                onClick={() => onCommand(command.id)}
              >
                <Glyph paths={ICONS[id] ?? []} />
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
