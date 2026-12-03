"use client";

// The unread number is the one sidebar chip that answers: one click marks the
// scope it counts (a project, the Chats section, the Archive) read, so a long
// list of finished background runs is cleared in one gesture instead of one
// click per conversation.
//
// It is a real `button`, and a button cannot nest inside the row's fold button,
// which is why the chip's `.sidebar-project-tree-meta` box sits *beside* the
// title in the row and the header, not inside them. Layout survives the move:
// the title keeps `flex: 0 1 auto`, so the chips still follow the count's tail
// and the hover "＋"/"…" plate (padding on the row) pushes them clear.
//
// The running chip stays a plain `span`: a run is not something you dismiss.

interface Props {
  count: number;
  /** The whole tooltip and accessible name, already translated. */
  label: string;
  onMarkRead: () => void;
}

export function SidebarUnreadChip({ count, label, onMarkRead }: Props) {
  if (count <= 0) return null;
  return (
    <button
      type="button"
      className="sidebar-project-tree-chip is-unread"
      title={label}
      aria-label={label}
      onClick={(event) => {
        // The row's own click folds the project; the number answers for itself.
        event.stopPropagation();
        onMarkRead();
      }}
    >
      {count}
    </button>
  );
}
