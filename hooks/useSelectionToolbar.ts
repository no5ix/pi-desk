"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "@/lib/ime";
import {
  QUOTE_TOOLBAR_AUTOHIDE_MS,
  canCaptureToolbarSelection,
  createToolbarDismissState,
  idleToolbarState,
  openedToolbarState,
  reduceToolbarDismiss,
  type ToolbarDismissDecision,
  type ToolbarDismissEvent,
} from "@/lib/selection-toolbar";

export type QuotedSelection = {
  text: string;
  top: number;
  left: number;
  /** The assistant entry the selection sits in, when it sits in one. */
  sourceEntryId?: string;
};

type Options = {
  /** The Settings › General switch. A disabled toolbar captures nothing. */
  enabled: boolean;
  /** The text the toolbar quotes (the transcript). A selection outside it is not the toolbar's. */
  rootRef: React.RefObject<HTMLElement | null>;
  /** The strip itself. A gesture inside it is the strip's own work. */
  toolbarRef: React.RefObject<HTMLDivElement | null>;
  /** The bound for a browser that delivers no dismissal event. 0 turns it off. */
  autoHideMs?: number;
  /** Every close, from any cause, so the host can reset the panels it hung off the strip. */
  onClose?: () => void;
};

/**
 * The selected-text toolbar: what it captures and everything that takes it
 * away. The rules and the reasons are in `lib/selection-toolbar.ts`; this is the
 * DOM around them, and the part that must not be inferred from the reducer is
 * what a real browser's gestures do to a selection — the phone has broken both
 * directions of this, a strip that outlived a tap and a strip that wiped the
 * reader's drag. `e2e/selection-toolbar.mjs` measures both in Chromium.
 */
export function useSelectionToolbar({ enabled, rootRef, toolbarRef, autoHideMs = QUOTE_TOOLBAR_AUTOHIDE_MS, onClose }: Options) {
  const [selection, setSelection] = useState<QuotedSelection | null>(null);
  const selectionRef = useRef<QuotedSelection | null>(null);
  const dismissRef = useRef(createToolbarDismissState());
  const enabledRef = useRef(enabled);
  const inputOpenRef = useRef(false);
  const submittingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  enabledRef.current = enabled;
  onCloseRef.current = onClose;

  const apply = useCallback((decision: ToolbarDismissDecision) => {
    if (decision.close) {
      inputOpenRef.current = false;
      selectionRef.current = null;
      setSelection(null);
      onCloseRef.current?.();
    }
    // Only a finished tap ever sets this. See lib/selection-toolbar.ts.
    if (decision.clearPageSelection) window.getSelection()?.removeAllRanges();
  }, []);

  const dispatch = useCallback((event: ToolbarDismissEvent) => {
    if (!enabledRef.current || !selectionRef.current) return;
    const outcome = reduceToolbarDismiss(dismissRef.current, event, Date.now());
    dismissRef.current = outcome.state;
    apply(outcome.decision);
  }, [apply]);

  const pageSelectionGone = useCallback(() => {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const root = rootRef.current;
    return !selection
      || selection.isCollapsed
      || !range
      || !root?.contains(range.commonAncestorContainer)
      || !selection.toString().trim();
  }, [rootRef]);

  /** The transcript's `onPointerUp`: a real selection in it opens the strip. */
  const captureFromPointerUp = useCallback(() => {
    if (!enabledRef.current) return;
    const now = Date.now();
    if (!canCaptureToolbarSelection(dismissRef.current, now)) return;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const root = rootRef.current;
    if (!selection || selection.isCollapsed || !range || !root || !root.contains(range.commonAncestorContainer)) {
      selectionRef.current = null;
      setSelection(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      selectionRef.current = null;
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer as Element
      : range.commonAncestorContainer.parentElement;
    const start = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as Element
      : range.startContainer.parentElement;
    const end = range.endContainer.nodeType === Node.ELEMENT_NODE
      ? range.endContainer as Element
      : range.endContainer.parentElement;
    const sourceEntryId = [ancestor, start, end]
      .map((element) => element?.closest<HTMLElement>("[data-message-role=\"assistant\"]")?.dataset.entryId)
      .find((entryId): entryId is string => Boolean(entryId));
    const next: QuotedSelection = {
      text,
      top: Math.min(window.innerHeight - 44, rect.bottom + 8),
      left: Math.max(64, Math.min(window.innerWidth - 64, rect.left + rect.width / 2)),
      sourceEntryId,
    };
    dismissRef.current = openedToolbarState(dismissRef.current, now);
    selectionRef.current = next;
    setSelection(next);
  }, [rootRef]);

  /** Take the strip away and leave the page's selection to the reader. */
  const close = useCallback(() => {
    dismissRef.current = idleToolbarState(dismissRef.current);
    inputOpenRef.current = false;
    selectionRef.current = null;
    setSelection(null);
    onCloseRef.current?.();
  }, []);

  useEffect(() => {
    const insideToolbar = (target: EventTarget | null) => Boolean(toolbarRef.current?.contains(target as Node));
    const onPointerDown = (event: PointerEvent) => dispatch({
      type: "pointerdown",
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      insideToolbar: insideToolbar(event.target),
      inputOpen: inputOpenRef.current,
    });
    const onPointerMove = (event: PointerEvent) => dispatch({ type: "pointermove", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
    const onPointerUp = (event: PointerEvent) => dispatch({
      type: "pointerup",
      pointerId: event.pointerId,
      insideToolbar: insideToolbar(event.target),
      inputOpen: inputOpenRef.current,
    });
    const onPointerCancel = (event: PointerEvent) => dispatch({ type: "pointercancel", pointerId: event.pointerId });
    const onSelectionChange = () => dispatch({ type: "selectionchange", selectionGone: pageSelectionGone(), inputOpen: inputOpenRef.current });
    const onScroll = (event: Event) => dispatch({ type: "scroll", insideToolbar: insideToolbar(event.target), inputOpen: inputOpenRef.current });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
      // Only a live strip takes the key. The old unconditional take — preventDefault
      // and stopPropagation before dispatching — swallowed every Escape on a chat
      // page: Settings' document-bubble listener registers later than this one and
      // obeys `defaultPrevented` (lib/stacked-dialog `listenForPanelEscape`), so with
      // an idle strip mounted the dialog, every menu registered after it, and the
      // global agent-stop behind them all ignored the key (measured: Escape landed on
      // a Settings slider as `prevented=true` at document, and the dialog never
      // closed). An idle strip leaves the key to the page.
      if (selectionRef.current === null) return;
      event.preventDefault();
      event.stopPropagation();
      dispatch({ type: "escape", submitting: submittingRef.current });
    };
    // Capture phase: a control that stops propagation must not be able to
    // swallow a dismissal.
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dispatch, pageSelectionGone, toolbarRef]);

  useEffect(() => {
    if (!selection || autoHideMs <= 0) return;
    const timer = window.setTimeout(() => dispatch({ type: "autohide", inputOpen: inputOpenRef.current }), autoHideMs);
    return () => window.clearTimeout(timer);
  }, [selection, autoHideMs, dispatch]);

  /**
   * The strip's small composer is a dialog of its own: a tap beside it and the
   * auto-hide leave it alone while the reader is typing. Written as a ref, not
   * only as state, because "Ask in side chat" clears the page selection in its
   * own click handler, and the state has not landed when the resulting
   * `selectionchange` fires.
   */
  const setInputOpen = useCallback((open: boolean) => {
    inputOpenRef.current = open;
  }, []);
  const setSubmitting = useCallback((submitting: boolean) => {
    submittingRef.current = submitting;
  }, []);

  return { selection, captureFromPointerUp, close, setInputOpen, setSubmitting };
}
