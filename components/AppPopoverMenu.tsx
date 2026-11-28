"use client";

import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { popClass } from "@/hooks/usePopTransition";

/**
 * One row of an anchored menu. `heading` is a caption, not a row: it labels the
 * group under it ("Projects"), the way the composer's `+` menu captions its
 * pages. `checked` makes the row a switch (a `menuitemcheckbox`), which is what
 * a menu row that turns something on and off is.
 */
export interface AppPopoverMenuItem {
  id: string;
  label: string;
  /** Small monospace text at the row's right edge — a count, a branch, a path tail. */
  hint?: string;
  /** The row's tooltip: the words a one-line label cannot carry. */
  title?: string;
  icon?: ReactNode;
  heading?: string;
  separator?: boolean;
  checked?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
}

interface Props {
  menuRef: RefObject<HTMLDivElement | null>;
  pos: { top: number; left: number };
  /** The menu's name for the accessibility tree. */
  label: string;
  items: readonly AppPopoverMenuItem[];
  /** Held mounted for the shared exit animation (hooks/usePopTransition.ts). */
  closing?: boolean;
  onClose?: () => void;
  className?: string;
  width?: number;
}

/**
 * The app's menu surface, opened beside a toolbar button.
 *
 * It is the same `.app-menu` panel every menu in the app wears — the palette,
 * the radii, the inset, the row states (app/native-theme.css) — and it is
 * portalled to `document.body` so a panel that clips (`overflow: hidden`)
 * cannot cut it: the tab bar and the file-list toolbar both sit inside columns
 * that clip. `useMenuNavigation` gives the arrows, Home/End, Escape and the
 * initial focus; `useAnchoredMenu` gives the spot, the outside click and the
 * shared animation.
 */
export function AppPopoverMenu({
  menuRef,
  pos,
  label,
  items,
  closing = false,
  onClose = () => {},
  className = "",
  width,
}: Props) {
  useMenuNavigation(true, menuRef, onClose);

  return createPortal(
    <div
      ref={menuRef}
      className={`native-popover app-menu app-popover-menu${popClass(closing)}${className ? ` ${className}` : ""}`}
      role="menu"
      aria-label={label}
      style={{ top: pos.top, left: pos.left, ...(width ? { width } : null) }}
    >
      {items.map((item, index) => {
        if (item.heading) {
          return (
            <div key={`${item.id}-${index}`} className="composer-menu-heading" data-separated={index > 0 ? "" : undefined}>
              {item.heading}
            </div>
          );
        }
        if (item.separator) {
          return <div key={`${item.id}-${index}`} className="app-menu-separator" role="separator" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={item.checked}
            disabled={item.disabled}
            title={item.title}
            className="app-popover-menu-item"
            onClick={() => {
              onClose();
              item.onSelect?.();
            }}
          >
            {item.icon ? <span className="app-popover-menu-icon">{item.icon}</span> : null}
            <span className="app-popover-menu-label">{item.label}</span>
            {item.hint ? <span className="app-popover-menu-hint">{item.hint}</span> : null}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
