"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { scrollMovesAnchor } from "@/lib/menu-placement";
import { GitRequestError } from "./git-api";
import { takeEscape } from "@/hooks/useKeyboardShortcuts";
import { TopbarTip, useTopbarTip, deviceCanHover } from "../TopbarTip";

/**
 * The panel's shared pieces. Menus use the application's `.app-menu` surface
 * (AGENTS.md: every popup is the same surface), states are words the message
 * pack owns, and the formatters are here so a timestamp reads the same in the
 * graph, the commit list and the shelf rows.
 */

export interface GitMenuItem {
  id: string;
  label: string;
  hint?: string;
  /** The row's tooltip: the words a one-line label cannot carry. */
  title?: string;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

export interface Anchored {
  top: number;
  left: number;
}

/** Where the pointer was when a menu was opened. */
export type GitMenuPoint = { x: number; y: number };

const MENU_MARGIN = 8;
export const MENU_WIDTH = 244;
const MENU_MAX_HEIGHT = 420;

/**
 * The row a menu belongs to. A menu opened from a row's button with the KEYBOARD
 * has no pointer to follow, so it opens under the row's left edge — the way a
 * native context menu does. Anchored to the button, it hung in the middle of the
 * list, and in a narrow panel the button's own x pushed it off the row it
 * described.
 */
const MENU_ROW_SELECTOR = ".git-branch-row, .git-log-row, .git-shelf-row, .git-change-row, [data-git-menu-row]";

/**
 * Place a menu at a point or beside an element, inside the viewport.
 *
 * A mouse menu opens under the pointer: the eye is already there, and a menu that
 * lands a hand's width away — at a row's other end, at a far window edge — makes
 * the reader hunt for the thing they just clicked. `point` is the pointer; with
 * one, the menu's corner goes to it and is pulled back into the window. Without
 * one (a keyboard opening), the row's left edge is the rule.
 *
 * Exported for the browser-side check: the pointer and the row's left edge are
 * the rules, and a check that cannot call the placement code can only measure a
 * screenshot.
 */
export function anchorTo(
  anchor: GitMenuPoint | Element,
  width = MENU_WIDTH,
  point?: GitMenuPoint,
): Anchored {
  if (point) {
    // The pointer is the anchor: the menu's top-left corner goes to it, clamped
    // so a menu opened near an edge still shows all of itself.
    const left = Math.max(MENU_MARGIN, Math.min(point.x, window.innerWidth - width - MENU_MARGIN));
    const top = Math.max(MENU_MARGIN, Math.min(point.y, window.innerHeight - MENU_MARGIN - 40));
    return { top, left };
  }
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, top: anchor.y, bottom: anchor.y + 1, right: anchor.x };
  const row = anchor instanceof Element ? anchor.closest(MENU_ROW_SELECTOR) : null;
  const leftEdge = row ? row.getBoundingClientRect().left : rect.left;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const left = Math.max(MENU_MARGIN, Math.min(leftEdge, viewportWidth - width - MENU_MARGIN));
  const spaceBelow = viewportHeight - rect.bottom - MENU_MARGIN;
  const spaceAbove = rect.top - MENU_MARGIN;
  const top = spaceBelow < 160 && spaceAbove > spaceBelow
    ? Math.max(MENU_MARGIN, rect.top - MENU_MAX_HEIGHT)
    : Math.min(rect.bottom + 2, viewportHeight - MENU_MARGIN - 40);
  return { top, left };
}

export interface GitMenuState {
  items: GitMenuItem[];
  position: Anchored;
  /** The control the menu was opened from; a scroll inside it moves the menu. */
  anchor: Element | null;
}

/**
 * One open menu per panel. `open(event, items)` from a click handler; the menu
 * closes on a choice, on Escape, on an outside press, and on scroll (a menu
 * anchored to a row that scrolled away is a menu aimed at nothing).
 */
export function useGitMenu() {
  const [menu, setMenu] = useState<GitMenuState | null>(null);
  const close = useCallback(() => setMenu(null), []);

  const open = useCallback((anchor: Element | GitMenuPoint, items: GitMenuItem[], point?: GitMenuPoint) => {
    setMenu({
      items,
      position: anchorTo(anchor, MENU_WIDTH, point),
      anchor: anchor instanceof Element ? anchor : null,
    });
  }, []);

  const openAtPointer = useCallback((event: { currentTarget: Element; clientX: number; clientY: number; detail: number }, items: GitMenuItem[]) => {
    open(event.currentTarget, items, pointerFrom(event));
  }, [open]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // The menu took the key: dismissing it is the whole gesture. `stopPropagation` keeps the
        // app's global Esc (window) from running, and `preventDefault` says the same thing to
        // every listener that asks the question the documented way — `defaultPrevented`.
        takeEscape(event);
        event.stopPropagation();
        close();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest(".app-menu")) return;
      close();
    };
    // A capture-phase scroll listener sees every scroller in the app, including
    // the chat's auto-scroll. Only a scroll that moves this menu's own anchor
    // takes the menu away (the app's rule for every anchored menu).
    const onScroll = (event: Event) => {
      if (!scrollMovesAnchor(event.target, menu.anchor)) return;
      close();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menu, close]);

  return { menu, open, openAtPointer, close };
}

export function GitMenu({ menu, onDone, layer = "panel" }: { menu: GitMenuState; onDone: () => void; layer?: "panel" | "page" }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(0);
  const actionable = menu.items.filter((item) => !item.separator);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // Clamp once the height is known, so a long menu does not spill below the panel.
    const rect = host.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - MENU_MARGIN) {
      host.style.top = `${Math.max(MENU_MARGIN, window.innerHeight - rect.height - MENU_MARGIN)}px`;
    }
    if (rect.right > window.innerWidth - MENU_MARGIN) {
      host.style.left = `${Math.max(MENU_MARGIN, window.innerWidth - rect.width - MENU_MARGIN)}px`;
    }
    host.querySelector<HTMLButtonElement>("button[role^='menuitem']:not([disabled])")?.focus();
  }, [menu]);

  const move = (delta: number) => {
    const count = actionable.length;
    if (!count) return;
    const next = (focused + delta + count) % count;
    setFocused(next);
    const buttons = hostRef.current?.querySelectorAll<HTMLButtonElement>("button[role^='menuitem']:not([disabled])");
    buttons?.[next]?.focus();
  };

  return (
    <div
      ref={hostRef}
      className={`native-popover app-menu git-menu${layer === "page" ? " git-menu--page" : ""}`}
      role="menu"
      style={{ top: menu.position.top, left: menu.position.left, maxHeight: MENU_MAX_HEIGHT }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          move(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          move(-1);
        }
      }}
    >
      {menu.items.map((item, index) =>
        item.separator ? (
          <div key={`${item.id}-${index}`} className="app-menu-separator" role="separator" />
        ) : (
          <button
            key={item.id}
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={item.checked}
            className={`git-menu-item${item.danger ? " is-danger" : ""}`}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              onDone();
              item.onSelect?.();
            }}
          >
            <span className="git-menu-label">{item.label}</span>
            {item.hint ? <span className="git-menu-hint">{item.hint}</span> : null}
          </button>
        ),
      )}
    </div>
  );
}

/**
 * The pointer's position for a menu, or nothing when the control was opened by
 * the keyboard: a click React synthesises from Enter or Space carries `detail: 0`
 * and a clientX of 0, and a menu aimed at the window's top-left corner is worse
 * than the row's own edge. `useGitMenu` keeps the row rule for that case.
 */
export function pointerFrom(event: { clientX: number; clientY: number; detail: number }): GitMenuPoint | undefined {
  if (!event.detail) return undefined;
  return { x: event.clientX, y: event.clientY };
}

/** A row's kebab button: a pointer target for a menu, with the label for a
 *  screen reader (the app's rule: no bare icon). */
export function GitRowMenuButton({
  label,
  items,
  onOpen,
  disabled,
}: {
  label: string;
  items: GitMenuItem[];
  /** `point` is where the pointer was, for a menu that opens under it; it is
   *  undefined for a keyboard opening, where the row's left edge is the rule. */
  onOpen: (anchor: Element, items: GitMenuItem[], point?: GitMenuPoint) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="git-row-menu-button"
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(event.currentTarget, items, pointerFrom(event));
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(event.currentTarget, items, pointerFrom(event));
      }}
    >
      <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
        <circle cx="6" cy="2.4" r="1.1" fill="currentColor" />
        <circle cx="6" cy="6" r="1.1" fill="currentColor" />
        <circle cx="6" cy="9.6" r="1.1" fill="currentColor" />
      </svg>
    </button>
  );
}

export function GitTabs<T extends string>({
  value,
  onChange,
  items,
  ariaLabel,
  className = "",
}: {
  value: T;
  onChange: (value: T) => void;
  items: Array<{ id: T; label: string; badge?: number; title?: string; icon?: ReactNode }>;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div className={`git-tabs ${className}`} role="tablist" aria-label={ariaLabel}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          className={`git-tab${value === item.id ? " is-active" : ""}${item.icon ? " is-icon" : ""}`}
          title={item.title ?? item.label}
          aria-label={item.label}
          onClick={() => onChange(item.id)}
        >
          {/* An icon row carries no words: the glyph is the row, and the label lives in
              the tooltip and the accessible name. */}
          {item.icon ? item.icon : item.label}
          {item.badge ? <span className="git-tab-badge">{item.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

/* The glyphs the panel's tab rows wear. One box (16), one stroke (1.3), currentColor —
   the same drawing as the panel's icon buttons, so a tab and a button in the same row
   are cut from one sheet. */
const TAB_ICON = {
  width: 14,
  height: 14,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.3,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** The commit graph: the log's rows. */
export function GitLogIcon() {
  return (
    <svg {...TAB_ICON}>
      <circle cx="3.1" cy="3.6" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="3.1" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="3.1" cy="12.4" r="1.15" fill="currentColor" stroke="none" />
      <path d="M6.2 3.6h7.4M6.2 8h7.4M6.2 12.4h7.4" />
    </svg>
  );
}

/** One commit: the dot on the line. */
export function GitCommitIcon() {
  return (
    <svg {...TAB_ICON}>
      <circle cx="8" cy="8" r="2.5" />
      <path d="M1.6 8h3.9M10.5 8h3.9" />
    </svg>
  );
}

/** The side column: a box with the divider that names the branches half. The
 *  **Commits** head's fold press wears it (2026-01, by request): the whole branches
 *  column opens and closes under it, so the glyph is the column, not a chevron.
 *  The same 16-box and stroke as the tab glyphs, so the head's controls stay one sheet. */
export function GitSidePanelIcon() {
  return (
    <svg {...TAB_ICON}>
      <rect x="1.6" y="2.8" width="12.8" height="10.4" rx="1.6" />
      <path d="M6.4 2.8v10.4" />
    </svg>
  );
}

/** The branch tree. */
export function GitBranchIcon() {
  return (
    <svg {...TAB_ICON}>
      <circle cx="4.6" cy="3.6" r="1.9" />
      <circle cx="4.6" cy="12.4" r="1.9" />
      <circle cx="11.6" cy="6.4" r="1.9" />
      <path d="M4.6 5.5v5" />
      <path d="M11.6 8.4c0 2.2-2.1 3-4.3 3.3" />
    </svg>
  );
}

/** A tag: the label with its hole — the glyph the branch list already wears on its
 *  tag rows, so a tag says the same thing in the commit log's chips. */
export function GitTagIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M2.5 2.5h5.6l5.4 5.4-5.6 5.6-5.4-5.4z" />
      <circle cx="5.4" cy="5.4" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** The Shelf — a stash: the box that holds the work away. */
export function GitShelfIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M2.2 4.8h11.6v8.2H2.2z" />
      <path d="M2.2 4.8l2-2.4h7.6l2 2.4M8 7.2v3.6" />
    </svg>
  );
}

/** The refresh glyph: the panel's read-again buttons, and the mark that turns
 *  while git is working. One shape for both, so a row that says "Fetch its
 *  remote…" moves the same arrow the button that started it wears. */
export function GitRefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6V5.4H10.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Unshelve: the work lifted out of a shelf. */
export function GitUnshelveIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M2.6 7.4v5.4h10.8V7.4" />
      <path d="M8 10.6V3.4M5.4 5.9 8 3.3l2.6 2.6" />
    </svg>
  );
}

/** Update from upstream: the upstream's commits moving down into the checkout. */
export function GitPullIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M8 2.4v6.4M5.4 6.2 8 8.8l2.6-2.6" />
      <path d="M2.6 11.4h10.8" />
    </svg>
  );
}

/** The close press's `x`: two strokes crossing in the box's middle. */
export function GitCloseIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M4.6 4.6 11.4 11.4M11.4 4.6 4.6 11.4" />
    </svg>
  );
}

export function GitTrashIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M3.1 4.4h9.8M6.3 3.1h3.4" />
      <path d="M4.3 4.4l.7 8.4h6l.7-8.4" />
      <path d="M6.7 6.7v3.9M9.3 6.7v3.9" />
    </svg>
  );
}

/** The check: the Git view's status row says a finished batch with it (2026-12, by request).
 *  A check, not the turned arrow — the row's ladder is the arrow while git has the work, the
 *  check the moment it answered, the triangle for the ref it would not delete. */
export function GitSuccessIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M2.8 8.4l3.7 3.7 6.7-8" />
    </svg>
  );
}

/** The warning triangle, in the panel's own glyph box: the task card's failed row drew this
 *  shape first, and the Git view's status row leads a refusal with it (2026-12, by request).
 *  A triangle, not a bare exclamation — at this size a stem and a dot read as a mark of
 *  unknown weight, and this is the glyph that says "git did not do this one". */
export function GitWarningIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M8 2.9 1.9 13.4h12.2L8 2.9Z" />
      <path d="M8 6.6v3.2M8 11.5h.01" />
    </svg>
  );
}

/**
 * The Git view's foot row item for news git refused: the warning triangle, one line of
 * git's words, and the app's tip for git's whole answer (2026-12, by request).
 *
 * The row is one line of words beside a dot and the branch's name, and git's answer is
 * not one line: a refused `git rebase --continue` prints the progress token, an `error:`
 * line, six `hint:` lines and a restatement — printed in the row, it filled the whole
 * side column in red and pushed the branches off the screen. So the row says the news
 * (`error: could not apply 02cbfce5…`) and the tip says it all.
 *
 * The tip is the header's surface, the one the commit row's ref chips already open from
 * inside this panel: a native `title` never opens on a phone, is slow on the desktop, and
 * cannot lay out git's line breaks. It is portalled for the same reason RefChips portals
 * it — the panel sits in a column that transforms and clips — and it is opened by hover
 * **or a tap** (`useTopbarTip`), which is the only way the full text is reachable there.
 *
 * It opens only when it has something to add. When git's whole answer is the one line the
 * row already prints, the hover paints that sentence a second time in a box over the
 * panel — the report was "don't show the small tip" — and a box that repeats the row
 * carries no news (2026-12).
 *
 * The press beside the words is the move the refusal offers: a failed read's "Read again",
 * a refused command's dismissal (2026-12, by request). The failure rows that used to print
 * under the rows carried that press in the red block; moving the sentence down to the foot
 * row moves the press with it, or the reader is left with a complaint and no way out.
 */
export function GitStatusWarningItem({
  text,
  title,
  fullText,
  actionLabel,
  onAction,
}: {
  /** The row's one line: git's news, ellipsized by CSS. */
  text: string;
  /** The tip's label row: the words naming what the text below is. */
  title: string;
  /** What the tip prints. Defaults to `text` — the row's own words, read whole. */
  fullText?: string;
  /** The press's word, shown only with `onAction`. */
  actionLabel?: string;
  onAction?: () => void;
}) {
  const { tipId, pop, pos, tipRef, hoverTapProps } = useTopbarTip<HTMLSpanElement>();
  const tipBody = fullText ?? text;
  /** The tip exists for what the row cannot fit, and for nothing else. git's answer is
   *  often exactly the one line the row already prints — a refused merge whose whole
   *  sentence is `Merging x failed: the working tree has uncommitted changes…` — and a
   *  hover that paints that same sentence in a second box over the panel is noise, not
   *  news (2026-12, by request: "don't show the small tip"). The tip opens only when it
   *  carries more than the row does: a multi-line answer, the `hint:` lines, a recovery. */
  const tipCarriesNews = tipBody.trim() !== text.trim();
  // A tip-bearing warning is a press target on any device (2026-02, by request: "I should be
  // able to click the error or warning on the git view bottom status bar to see its details").
  // A phone has no hover, so `hoverProps` alone left the row's whole answer unreachable there;
  // `hoverTapProps` is the app's tap-pins-the-tip rule, and the row's own action button keeps
  // its press: a tap on the button acts, a tap on the rest of the span opens the tip.
  //
  // On a phone **every** warning answers the tap (2026-02, by request: "on the mobile devices,
  // all the warnings and errors on the git view panel's bottom status bar should be clickable
  // to see the details tip, it should reuse the clicking or hovering over a error/warning on
  // desktop devices logic"). A phone's foot row is a few dozen pixels wide and the words
  // ellipsize, so there the one line the row prints is not the whole news even when git's
  // answer is one line — the tip is where the cut sentence finishes. The tip is the same
  // surface with the same tap-pins-the-tip rule the desktop's hover opens, reused, never a
  // phone-only widget. A hovering device keeps the 2026-12 rule above: the tip opens only
  // when it carries more than the row paints, because there the row shows its words whole.
  const pressOpensTip = tipCarriesNews || !deviceCanHover();
  const anchorProps = pressOpensTip
    ? {
        ...hoverTapProps,
        tabIndex: 0,
        onClick: (event: React.MouseEvent<HTMLSpanElement>) => {
          if ((event.target as HTMLElement).closest(".git-status-action")) return;
          hoverTapProps.onClick();
        },
      }
    : {};
  return (
    <>
      <span className="git-status-warning" role="alert" {...anchorProps}>
        <GitWarningIcon />
        <span className="git-status-item">{text}</span>
        {onAction && actionLabel ? (
          <button type="button" className="git-status-action" onClick={onAction}>
            {actionLabel}
          </button>
        ) : null}
      </span>
      {pressOpensTip && pop.mounted
        ? createPortal(
          <TopbarTip tipId={tipId} pos={pos} tipRef={tipRef} closing={pop.closing}>
            <span className="app-topbar-tip-label">{title}</span>
            <span className="app-topbar-tip-value git-operation-tip-value">{tipBody}</span>
          </TopbarTip>,
          document.body,
        )
        : null}
    </>
  );
}

/** Loading, empty and failure in words, announced the way the app's other
 *  panels announce them (the existing Git view's rule). */
export function GitState({
  kind,
  text,
  onRetry,
}: {
  kind: "loading" | "empty" | "error";
  text: string;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={`git-state git-state-${kind}`} role={kind === "error" ? "alert" : "status"} aria-live={kind === "error" ? "assertive" : "polite"}>
      {/* A read that is still running turns the refresh arrow. The span used to be
          empty, so the animation ran on a box with no content and the row read as a
          finished statement ("Reading the branches…") with nothing moving. */}
      {kind === "loading" ? <span className="git-panel-spin" aria-hidden="true"><GitRefreshIcon /></span> : null}
      <span>{text}</span>
      {kind !== "empty" && onRetry ? (
        <button type="button" className="git-inline-button" onClick={onRetry}>
          {t("gitPanel.reload")}
        </button>
      ) : null}
    </div>
  );
}

export function GitErrorLine({ error }: { error: GitRequestError | null }) {
  if (!error) return null;
  return (
    <div className="git-state git-state-error" role="alert">
      <span>
        {error.message}
        {error.recovery ? <span className="git-state-recovery"> {error.recovery}</span> : null}
      </span>
    </div>
  );
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "3m", "5h", "12d", "3 Feb" — the graph and the list share one shape. */
export function formatCommitTime(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const age = Math.max(0, now - time);
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  if (age < 30 * DAY) return `${Math.floor(age / DAY)}d`;
  const date = new Date(time);
  return `${date.getDate()} ${date.toLocaleString("en", { month: "short" })}`;
}

/**
 * The Log's date column: `2026-11-25 23:21`, local time, newest first.
 *
 * The relative form ("14h") is what a feed wants; a commit list is read for the
 * moment a change was made, and the user reads the column across a week of
 * commits. Zero padded, so the column sorts as it reads.
 */
export function formatLogDate(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The Log's date column on a phone: `11-25 23:21` — the same moment, minus the year.
 *
 * A phone's panel is 390px and a commit row is one line: the full
 * `2026-11-25 23:21` costs the row 104px, and the column that pays for it is the
 * subject, which is the row's reason. The year is the half a thumb never reads
 * while scrolling a branch; the full form stays as the cell's title, and CSS (not
 * JavaScript) picks which of the two a device paints.
 */
export function formatLogDateCompact(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatFullTime(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  return new Date(time).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** One letter, the way git's own `--porcelain` columns read, and the same class
 *  the file explorer's git marks use, so a `M` looks the same in both. */
export function statusLetter(status: string): { letter: string; className: string } {
  switch (status) {
    case "added":
    case "untracked":
      return { letter: "U", className: "is-added" };
    case "deleted":
      return { letter: "D", className: "is-deleted" };
    case "renamed":
    case "copied":
      return { letter: "R", className: "is-renamed" };
    case "conflicted":
      return { letter: "C", className: "is-conflicted" };
    default:
      return { letter: "M", className: "is-modified" };
  }
}

export function indexLetter(indexStatus: string): string {
  return indexStatus && indexStatus !== "?" ? indexStatus : "·";
}

export function workTreeLetter(workTreeStatus: string): string {
  return workTreeStatus && workTreeStatus !== "?" ? workTreeStatus : "·";
}

/** A short path with the tail kept: `lib/git/.../git-executor.ts` is the reading
 *  shape a narrow panel needs. */
export function middleEllipsis(filePath: string, max = 46): string {
  const clean = filePath.replace(/\\/g, "/");
  if (clean.length <= max) return clean;
  const head = clean.split("/")[0] ?? clean;
  const tail = clean.split("/").pop() ?? clean;
  const budget = max - head.length - tail.length - 3;
  if (budget < 4) return `…${tail.slice(-(max - 1))}`;
  return `${head}/…/${tail}`;
}

export function fileName(filePath: string): string {
  return filePath.replace(/\\/g, "/").split("/").pop() ?? filePath;
}

/** A relative path grouped by directory, for the tree the commit panel shows. */
export function pathSegments(filePath: string): string[] {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

export function useAutoFocus<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (active) ref.current?.focus();
  }, [active]);
  return ref;
}

export function GitIconButton({
  label,
  onClick,
  disabled,
  active,
  plain,
  danger,
  children,
  title,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  /** Ink, never a plate: no background at rest, under the pointer, or on the press. */
  plain?: boolean;
  /** The ink of what the press destroys. The word never carries it: a destructive press
   *  in a row of glyphs is a glyph in the destructive colour, as the task card's Stop is. */
  danger?: boolean;
  children: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      className={`git-icon-button${active ? " is-active" : ""}${plain ? " is-plain" : ""}${danger ? " is-danger" : ""}`}
      title={title ?? label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** A small dialog: the app's dialog surface, opened over the panel. */
export function GitDialog({
  title,
  onClose,
  children,
  footer,
  width = 520,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Dismissing the menu is the whole gesture: the key is taken, so the app's global Esc
        // does not stop a run behind the menu the reader was closing.
        takeEscape(event);
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="git-dialog-backdrop" role="presentation" onPointerDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="git-dialog" role="dialog" aria-modal="true" aria-label={title} style={{ maxWidth: width }}>
        <div className="git-dialog-header">
          <span className="git-dialog-title">{title}</span>
          <button type="button" className="git-dialog-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="git-dialog-body">{children}</div>
        {footer ? <div className="git-dialog-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function GitTextInput({
  label,
  value,
  onChange,
  placeholder,
  autoFocus,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  type?: string;
}) {
  return (
    <label className="git-field">
      <span className="git-field-label">{label}</span>
      <input
        className="git-input"
        type={type}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

export function GitCheckbox({
  label,
  checked,
  onChange,
  indeterminate,
  title,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  indeterminate?: boolean;
  title?: string;
  /** A row the operation cannot act on (the checked-out branch): the box shows and answers nothing. */
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      className="git-checkbox"
      type="checkbox"
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      title={title ?? label}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
      onClick={(event) => event.stopPropagation()}
    />
  );
}
