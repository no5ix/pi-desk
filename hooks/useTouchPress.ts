"use client";

import { useCallback, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  createTouchPress,
  isClickOfFreshTouchActivation,
  noteTouchActivation,
  touchPressCancel,
  touchPressDown,
  touchPressUp,
} from "@/lib/touch-press";

/**
 * Press props for a control a finger taps near a focused composer — the prompt
 * row's "Cancel" and "Edit from here" (`components/MessageView.tsx`) — where
 * iOS Safari can consume the tap in the keyboard's dismissal and deliver no
 * `click` at all. Spread the returned props on a `<button>` in place of its
 * `onClick`: the touch press acts at the pointer's lift, and the synthesized
 * click of that tap is swallowed page-wide while the activation is fresh — the
 * press's commit can mount a *new* control under the tap's spot (opening an
 * edit mounts "Cancel" where "Edit from here" was), and that click belongs to
 * the press that already acted. Mouse and keyboard keep the browser's click.
 *
 * The press also blurs the focused field under the finger — the same release the
 * phone terminal's row takes (`components/TerminalComposer.tsx`) — so the
 * keyboard starts closing while the finger is still down and the tap lands on a
 * layout that has settled.
 *
 * All the deciding is `lib/touch-press.ts`, pinned as event sequences.
 */
export function useTouchPress(onAction: (() => void) | undefined) {
  const actionRef = useRef(onAction);
  actionRef.current = onAction;
  const pressRef = useRef(createTouchPress());

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") return;
    pressRef.current = touchPressDown(pressRef.current, event.clientX, event.clientY);
    const active = event.currentTarget.ownerDocument.activeElement;
    if (isEditableField(active) && active !== event.currentTarget) active.blur();
  }, []);

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") return;
    const { press, outcome } = touchPressUp(pressRef.current, event.clientX, event.clientY);
    pressRef.current = press;
    if (outcome === "fire") {
      // The activation's commit mounts new controls under the tap's synthesized
      // click; the page-wide window swallows that click wherever it lands.
      noteTouchActivation(Date.now());
      actionRef.current?.();
    }
  }, []);

  const onPointerCancel = useCallback(() => {
    pressRef.current = touchPressCancel(pressRef.current);
  }, []);

  const onClick = useCallback(() => {
    // A click riding on a touch press that already acted is swallowed while the
    // activation is fresh — on this control, or on a neighbour the commit mounted
    // under the tap's spot. Beyond the window a click is its own gesture (mouse,
    // keyboard, or a tap whose click arrived late) and always acts.
    if (isClickOfFreshTouchActivation(Date.now())) return;
    actionRef.current?.();
  }, []);

  return { onPointerDown, onPointerUp, onPointerCancel, onClick };
}

function isEditableField(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable
    || el.matches("input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]), textarea, select");
}
