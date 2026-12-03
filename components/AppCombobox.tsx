"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type InputHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { isImeComposing } from "@/lib/ime";
import { scrollMovesAnchor, visibleViewportBox, MENU_MARGIN } from "@/lib/menu-placement";
import { usePopTransition } from "@/hooks/usePopTransition";

type AppComboboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "list" | "role"> & {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly string[];
  "aria-label": string;
  /**
   * Whether the field's **first** focus — the one `autoFocus` gives it when a panel opens —
   * may show the suggestions. Default true, the field's own rule: a field a pointer reached
   * is a field being read, and its suggestions are the news.
   *
   * `false` is for a field a panel focuses **for** the reader. The new-worktree form
   * autofocuses its branch field, so the panel opened with a portal list of every branch in
   * the repository drawn over its own sentence, its folder row and its Create row: the form
   * arrived with a popup the reader never asked for, and the full branch list is already in
   * the page behind it. Typing, ArrowDown/ArrowUp, a click and a re-focus still open it.
   */
  openOnAutoFocus?: boolean;
};

/** Free text with app-themed suggestions; typing a new value remains valid. */
export function AppCombobox({ value, onValueChange, options, openOnAutoFocus = true, onKeyDown, onFocus, onBlur, ...props }: AppComboboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();
  // True until the mount is committed. React focuses an `autoFocus` field in the commit
  // phase, before the passive effect below runs, so a focus handler that reads this during
  // the mount is looking at a focus nobody caused. Every focus after it is a click, a Tab
  // or a re-focus, and that is a question the field is allowed to answer.
  const mountingRef = useRef(true);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const matches = [...new Set(options)].filter((option) => option.toLocaleLowerCase().includes(value.toLocaleLowerCase()));
  const visible = open && matches.length > 0 && Boolean(anchor);
  // The suggestion list leaves the way it came (the shared `app-pop-out`). Typing can
  // empty `matches` in the same click that closes the list, so the exiting box keeps the
  // last list it showed: a closing panel that has lost its rows reads as a flash.
  const pop = usePopTransition(visible);
  const shownMatches = useRef(matches);
  if (matches.length > 0) shownMatches.current = matches;

  useEffect(() => {
    mountingRef.current = false;
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (inputRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", outside);
    // A scroll shuts the suggestions away only when it carries the field off. The chat
    // scrolls itself while a session streams, and that closed the list mid-typing.
    const onScroll = (event: Event) => {
      if (scrollMovesAnchor(event.target, inputRef.current)) close();
    };
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  useEffect(() => {
    if (active >= 0) panelRef.current?.querySelectorAll('[role="option"]')[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const select = (next: string) => { setOpen(false); setActive(-1); onValueChange(next); };
  // The box the popup may occupy is the **visual** viewport, not the layout one: on a phone the
  // layout viewport keeps its full height while the software keyboard covers half the screen, and a
  // suggestions list placed by that height is a list under the keys. The branch field of the
  // new-worktree form is exactly that field — the keyboard is open the moment the panel opens.
  // `lib/menu-placement.ts`'s `visibleViewportBox` is the app's one answer for it, and
  // `components/ComposerBranchMenu.test.mjs` keeps a layout-viewport read out of this file.
  const box = visibleViewportBox();
  const boxRight = box.left + box.width;
  const boxBottom = box.top + box.height;
  const width = anchor ? Math.min(Math.max(anchor.width, 240), box.width - 2 * MENU_MARGIN) : 0;
  const above = anchor ? boxBottom - anchor.bottom < 170 && anchor.top > boxBottom - anchor.bottom : false;

  return (
    <>
      <input {...props} ref={inputRef} value={value} role="combobox" autoComplete="off" aria-autocomplete="list"
        aria-expanded={visible} aria-controls={visible ? id : undefined} aria-activedescendant={visible && active >= 0 && active < matches.length ? `${id}-${active}` : undefined}
        onFocus={(event) => {
          // Only a focus the reader caused asks for the list; see `openOnAutoFocus`.
          if (openOnAutoFocus || !mountingRef.current) {
            setAnchor(event.currentTarget.getBoundingClientRect());
            setOpen(true);
          }
          onFocus?.(event);
        }}
        onBlur={(event) => { setOpen(false); onBlur?.(event); }}
        onChange={(event) => { setAnchor(event.currentTarget.getBoundingClientRect()); setOpen(true); setActive(-1); onValueChange(event.target.value); }}
        onKeyDown={(event) => {
          if (isImeComposing(event)) { onKeyDown?.(event); return; }
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matches.length > 0) {
            event.preventDefault(); setAnchor(event.currentTarget.getBoundingClientRect()); setOpen(true);
            setActive((current) => current < 0 ? event.key === "ArrowDown" ? 0 : matches.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
          } else if (visible && event.key === "Enter" && active >= 0 && active < matches.length) {
            event.preventDefault(); select(matches[active]);
          } else if (visible && event.key === "Escape") {
            event.preventDefault(); event.stopPropagation(); setOpen(false);
          } else if (event.key === "Tab") setOpen(false);
          if (!event.defaultPrevented) onKeyDown?.(event);
        }} />
      {pop.mounted && anchor && createPortal(
        <div ref={panelRef} id={id} role="listbox" aria-label={props["aria-label"]} className={`native-popover app-menu app-combobox-menu${pop.className}`}
          style={{
            width,
            left: Math.max(box.left + MENU_MARGIN, Math.min(anchor.left, boxRight - width - MENU_MARGIN)),
            // One side or the other, named, so the object keeps a single type. The custom
            // property is the edge the shared pop animation grows from.
            top: above ? undefined : anchor.bottom + 6,
            bottom: above ? boxBottom - anchor.top + 6 : undefined,
            maxHeight: Math.max(48, Math.min(240, (above ? anchor.top - box.top : boxBottom - anchor.bottom) - 14)),
            ["--pop-origin"]: above ? "bottom center" : "top center",
          } as CSSProperties}>
          {shownMatches.current.map((option, index) => <button key={option} id={`${id}-${index}`} type="button" role="option" tabIndex={-1}
            aria-selected={active === index} className="app-menu-option" onPointerDown={(event) => event.preventDefault()}
            onMouseEnter={() => setActive(index)} onClick={() => select(option)}>{option}</button>)}
        </div>, document.body,
      )}
    </>
  );
}
