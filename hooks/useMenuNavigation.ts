"use client";

import { useEffect, useRef, type RefObject } from "react";
import { isImeComposing } from "@/lib/ime";

/**
 * Input types whose arrows belong to the field: the caret in text, the segments of a date/time
 * field, the step of a number. A `checkbox`/`radio` is not one of them — the menu's rows are the
 * thing to move between there — and neither is a `button`/`submit`/`file` plate.
 */
const FIELD_ARROW_TYPES = new Set([
  "text", "search", "url", "tel", "email", "password",
  "number", "range", "color",
  "date", "time", "datetime-local", "datetime", "month", "week",
]);

/**
 * Did this key come from a control that gives its arrow keys a meaning of its own?
 *
 * The menu's arrows are roving focus between rows, and a `keydown` from a field inside the panel
 * bubbles here. Stealing it is the report "in Send Later's time picker the up/down keys sometimes
 * move the focus to the row above": the minute segment never changed, because the panel answered
 * the key first. Where the field owns the arrows, the menu says nothing at all — no preventDefault,
 * no focus move — and Home/End stay the field's caret keys too.
 */
function keepsOwnArrowKeys(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  return FIELD_ARROW_TYPES.has((target as HTMLInputElement).type.toLowerCase());
}

/** Keyboard behavior shared by action menus and simple option lists. */
export function useMenuNavigation(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    // Attach to the ref'd element, not the first [role="menu"] inside it: a menu whose
  // pages swap (the composer's `+` hub) unmounts that list on the switch, and the
  // listener died with it, so ArrowDown did nothing on every page but the first.
  const panel = container;
    if (!panel) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const items = () => Array.from(panel.querySelectorAll<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled), button[role="menuitemcheckbox"]:not(:disabled), button[role="menuitemradio"]:not(:disabled), button[role="option"]:not(:disabled)',
    ));
    const buttons = items();
    const selected = buttons.find((button) => button.getAttribute("aria-selected") === "true" || button.getAttribute("aria-checked") === "true");
    /**
     * Focus a row, and bring it into the menu's own box.
     *
     * `preventScroll` is deliberate: a menu opened over a chat must not move the page
     * behind it. It has a cost the moment the menu is capped and scrolls (the file
     * list's `Open Project/Folder` names every project the app knows): the arrow key
     * moves the selection into a part of the list the reader cannot see, which reads
     * as the keys stopping working. So the row is revealed in the nearest box that
     * scrolls — the menu, never the page, which placement already keeps whole.
     */
    const focusRow = (row: HTMLElement | null | undefined) => {
      if (!row) return;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
    };
    focusRow(selected ?? buttons[0]);
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
      if (keys.includes(event.key)) {
        // A field that moves its own caret, segments, or value with the arrows keeps them.
        if (keepsOwnArrowKeys(event.target)) return;
        event.preventDefault();
        const rows = items();
        const index = rows.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
          : index < 0 ? (event.key === "ArrowUp" ? rows.length - 1 : 0)
          : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
        focusRow(rows[next]);
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        // A row can carry a "save as default" star beside it. It is not one of the rows, so
        // Right reaches it and Left comes back; Enter then saves, as a click would.
        const active = document.activeElement;
        if (!(active instanceof HTMLElement)) return;
        const row = active.parentElement;
        if (event.key === "ArrowRight" && active.matches('[role="option"]')) {
          const star = row?.querySelector<HTMLButtonElement>("button.app-default-star:not(:disabled)");
          if (star) {
            event.preventDefault();
            focusRow(star);
          }
        } else if (event.key === "ArrowLeft" && active.matches("button.app-default-star")) {
          event.preventDefault();
          focusRow(row?.querySelector<HTMLButtonElement>('[role="option"]'));
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      } else if (event.key === "Tab") {
        // Let the browser move focus before removing the menu.
        window.setTimeout(() => closeRef.current(), 0);
      }
    };
    panel.addEventListener("keydown", onKeyDown);
    return () => {
      panel.removeEventListener("keydown", onKeyDown);
      if (trigger?.isConnected && (panel.contains(document.activeElement) || document.activeElement === document.body)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open, containerRef]);
}
