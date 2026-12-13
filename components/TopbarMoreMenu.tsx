"use client";

import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMenuPlacement } from "@/hooks/useMenuPlacement";
import type { MenuAnchor } from "@/lib/menu-placement";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { usePopTransition } from "@/hooks/usePopTransition";

interface TopbarMoreMenuProps {
  label: string;
  children: ReactNode;
  nativeMenuEnabled: boolean;
  onNativeMenu: (anchor: Element) => Promise<boolean>;
  onBeforeOpen: () => void;
  closeRef: MutableRefObject<(() => void) | null>;
  openRef: MutableRefObject<boolean>;
}

/**
 * Owns the header More menu's interaction state so opening it never schedules
 * an AppShell render. AppShell can be busy reconciling the conversation, editor,
 * sidebar and panels; this small component can still open independently.
 */
export function TopbarMoreMenu({
  label,
  children,
  nativeMenuEnabled,
  onNativeMenu,
  onBeforeOpen,
  closeRef,
  openRef,
}: TopbarMoreMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pop = usePopTransition(open);
  const placedPos = useMenuPlacement(pop.mounted ? anchor : null, menuRef);
  const close = useCallback(() => setOpen(false), []);
  closeRef.current = close;
  openRef.current = open;

  const position = useCallback((element?: Element | null) => {
    const rect = (element ?? triggerRef.current)?.getBoundingClientRect();
    if (!rect) return;
    setPos({ top: rect.bottom + 7, right: window.innerWidth - rect.right - 2 });
    setAnchor({ top: rect.top, bottom: rect.bottom, right: rect.right + 2 });
  }, []);

  useMenuNavigation(open && Boolean(pos), menuRef, close);

  useEffect(() => {
    if (!open) return;
    const update = () => position();
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) close();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  return (
    <div className="app-topbar-more" ref={triggerRef}>
      <button
        className="native-toolbar-button app-topbar-more-trigger"
        type="button"
        onClick={(event) => {
          onBeforeOpen();
          if (nativeMenuEnabled) {
            void onNativeMenu(event.currentTarget).then((shown) => {
              if (!shown) {
                position(event.currentTarget);
                setOpen(true);
              }
            });
            return;
          }
          position(event.currentTarget);
          setOpen((current) => !current);
        }}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        style={{
          display: "flex", alignItems: "center", gap: 5,
          height: "100%", padding: "0 12px",
          background: open ? "var(--bg-selected)" : "none",
          border: "none",
          borderTop: open ? "2px solid var(--accent)" : "2px solid transparent",
          color: open ? "var(--text)" : "var(--text-muted)",
          cursor: "pointer",
          fontSize: "var(--fs-micro)", whiteSpace: "nowrap",
          transition: "color var(--dur-fast) var(--ease-native), background var(--dur-fast) var(--ease-native)",
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.65" />
          <circle cx="12" cy="12" r="1.65" />
          <circle cx="19" cy="12" r="1.65" />
        </svg>
      </button>
      {pop.mounted && pos && createPortal(
        <div
          ref={menuRef}
          className={`native-popover app-menu app-topbar-more-menu${pop.className}`}
          role="menu"
          aria-label={label}
          style={{
            position: "fixed", zIndex: 700,
            ...(placedPos
              ? { top: placedPos.top, left: placedPos.left }
              : { top: pos.top, right: pos.right }),
          }}
        >
          {children}
        </div>,
        document.body,
      )}
    </div>
  );
}
