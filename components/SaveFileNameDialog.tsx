"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";

/**
 * The name half of "save this temp file".
 *
 * The folder window (`components/DirectoryPicker`) answers *where*; a folder is not
 * a file, so this small window answers *what it is called*. It is the app's own
 * modal — the frame the trust dialog wears, the frame the confirm dialogs borrow —
 * because the alternative is an operating system sheet in front of the page, and the
 * page is what has to learn the answer: the tab takes the path, the editor on screen
 * becomes the saved file, and the header shows a path the tab never had before.
 *
 * The field opens with the name the buffer's syntax implies and the **stem**
 * selected, so a reader who only wants a different word starts typing and the
 * extension stays under the caret. Enter commits, Escape closes, and a name the
 * folder already holds is reported *in the window*: the field stays open and the
 * commit becomes "Save over it", the editor's own words for the same choice. Nothing
 * is written on a cancel — a buffer that empties itself when a dialog is dismissed is
 * a lost afternoon.
 */
export function SaveFileNameDialog({
  directory,
  suggestedName,
  busy,
  error,
  exists,
  onCancel,
  onConfirm,
}: {
  directory: string;
  suggestedName: string;
  busy: boolean;
  error: string | null;
  /** The folder holds a file with this name, so the commit is an overwrite. */
  exists: boolean;
  onCancel: () => void;
  onConfirm: (name: string, options: { overwrite: boolean }) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(suggestedName);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(busy);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    busyRef.current = busy;
    onCancelRef.current = onCancel;
  }, [busy, onCancel]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    const dot = suggestedName.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : suggestedName.length);
  }, [suggestedName]);

  const cancel = () => {
    if (!busyRef.current) onCancelRef.current();
  };

  const commit = () => {
    if (busyRef.current) return;
    onConfirm(name, { overwrite: exists });
  };

  return (
    <div
      className="project-trust-backdrop save-name-backdrop"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <div
        className="project-trust-dialog save-name-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="save-name-title"
        tabIndex={-1}
      >
        <div className="project-trust-body">
          <div className="project-trust-content">
            <div id="save-name-title" className="project-trust-title">{t("files.saveFileNameTitle")}</div>
            <p className="project-trust-text">{t("files.saveFileNameFolder")}</p>
            <code className="project-trust-path save-name-folder">{directory}</code>
            <label className="save-name-field">
              <span className="save-name-field-label">{t("files.saveFileNameLabel")}</span>
              <input
                ref={inputRef}
                className="save-name-input"
                type="text"
                value={name}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={error ? "true" : "false"}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commit();
                  }
                }}
              />
            </label>
            {error && <p className="save-name-error" role="alert">{error}</p>}
          </div>
        </div>
        <div className="project-trust-footer save-name-footer">
          <button type="button" className="project-trust-button" onClick={cancel}>
            {t("files.saveFileNameCancel")}
          </button>
          <button
            type="button"
            className="project-trust-button is-primary"
            disabled={busy || !name.trim()}
            aria-busy={busy ? "true" : undefined}
            onClick={commit}
          >
            {exists ? t("files.editorOverwrite") : t("files.saveFileNameConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
