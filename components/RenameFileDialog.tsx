"use client";

import { useEffect, useId, useRef, useState } from "react";
import { openStackedDialog } from "@/lib/stacked-dialog";

/**
 * The name prompt behind "Rename" where there is no row to rename in place.
 *
 * The file list renames inside its own row (`components/FileExplorer.tsx`): the
 * row is on screen, so an editor appears where the name was. A file tab has no
 * such row — the file may not even be in the tree the panel is showing — so the
 * panel asks in a dialog built on the same surface the app's other confirmations
 * use (`ChatConfirmDialog`): the same backdrop, the same footer, the same Escape
 * stacking. Enter commits, and the basename is selected so a new name can be
 * typed straight over it.
 */
export function RenameFileDialog({
  title,
  subject,
  body,
  initialName,
  confirmLabel,
  cancelLabel,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: {
  title: string;
  /** The file's current name, shown under the title: the thing about to be renamed. */
  subject: string;
  body: string;
  initialName: string;
  confirmLabel: string;
  cancelLabel: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}) {
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialName);
  const busyRef = useRef(busy);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    busyRef.current = busy;
    onCancelRef.current = onCancel;
  }, [busy, onCancel]);
  useEffect(() => openStackedDialog(document, dialogRef.current, () => {
    if (!busyRef.current) onCancelRef.current();
  }), []);
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    // Select the name, not the extension: the reader who renames `report.md`
    // to `notes` means `notes.md`, and a caret at the end forces them to say so.
    const dot = initialName.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : initialName.length);
  }, [initialName]);

  const trimmed = value.trim();
  const commit = () => {
    if (busy || !trimmed) return;
    onConfirm(trimmed);
  };

  return (
    <div
      role="presentation"
      className="project-trust-backdrop"
      onClick={(event) => {
        event.stopPropagation();
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-subject ${id}-body`}
        tabIndex={-1}
        className="project-trust-dialog chat-confirm-dialog"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.target === inputRef.current) {
            event.preventDefault();
            commit();
            return;
          }
          if (event.key !== "Tab") return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"));
          const first = controls[0];
          const last = controls.at(-1);
          if (!first) { event.preventDefault(); event.currentTarget.focus(); }
          else if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="project-trust-body">
          <div className="project-trust-content">
            <div id={`${id}-title`} className="project-trust-title">{title}</div>
            <div id={`${id}-subject`} className="chat-confirm-subject">{subject}</div>
            <div id={`${id}-body`} className="project-trust-text">{body}</div>
            <label className="chat-confirm-field">
              <input
                ref={inputRef}
                className="config-add-source-input"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          </div>
        </div>
        {error && <div role="alert" className="project-trust-error">{error}</div>}
        <div className="project-trust-footer">
          <button type="button" className="project-trust-button" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className="project-trust-button is-primary"
            onClick={commit}
            disabled={busy || !trimmed}
            aria-busy={busy || undefined}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
