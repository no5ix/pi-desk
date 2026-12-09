"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PendingComposerMessage } from "@/lib/composer-queue-types";
import { useI18n } from "@/hooks/useI18n";

export type ComposerQueueAction = "send" | "edit" | "delete";

/**
 * The row's own close (app/native-theme.css `--dur-outbox-row`) plus a couple of frames.
 * A timer, not `animationend`: under `prefers-reduced-motion: reduce` the animation is
 * switched off, so an event-driven unmount would never arrive.
 */
const ROW_LEAVE_MS = 240;

export function ComposerOutbox({ items, onAction }: {
  items: PendingComposerMessage[];
  onAction?: (id: string, action: ComposerQueueAction) => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<string | null>(null);
  const actionPending = useRef(false);
  /**
   * A row that leaves the queue has to leave the way a preview leaves the composer — the
   * queue sits in the band the composer floats over the transcript's tail, so a row removed
   * in one frame moves the conversation by the row in one frame. React unmounts the node the
   * frame its id goes out of `items`, and `1fr` of an empty grid track is zero, so the space
   * has nothing to animate from. `seenRef` remembers the row's content and `leaving` keeps a
   * closing ghost mounted for the length of the close: `Send now`, a delete, and a drained
   * queue all fold the row, then the tray.
   */
  const seenRef = useRef(new Map<string, PendingComposerMessage>());
  const [leaving, setLeaving] = useState<PendingComposerMessage[]>([]);
  const leaveTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const act = async (id: string, action: ComposerQueueAction) => {
    if (actionPending.current || !onAction) return;
    actionPending.current = true;
    setBusy(id);
    try { await onAction(id, action); } finally { actionPending.current = false; setBusy(null); }
  };

  useLayoutEffect(() => {
    const seen = seenRef.current;
    for (const item of items) seen.set(item.id, item);
    const present = new Set(items.map(item => item.id));
    const gone = [...seen.values()].filter(item => !present.has(item.id));
    for (const item of gone) seen.delete(item.id);
    if (gone.length === 0) return;
    const timers = leaveTimersRef.current;
    setLeaving((prev) => {
      // An id that came back (a send that failed and restored the item) is open again:
      // its ghost and its unmount timer go away.
      const kept = prev.filter((row) => present.has(row.id));
      for (const row of kept) {
        const timer = timers.get(row.id);
        if (timer) { clearTimeout(timer); timers.delete(row.id); }
      }
      const added = gone.filter((row) => !kept.some((row2) => row2.id === row.id));
      for (const row of added) {
        timers.set(row.id, setTimeout(() => {
          timers.delete(row.id);
          setLeaving((current) => current.filter((other) => other.id !== row.id));
        }, ROW_LEAVE_MS));
      }
      return [...kept, ...added];
    });
  }, [items]);

  useEffect(() => () => {
    for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
    leaveTimersRef.current.clear();
  }, []);

  const rows: Array<{ key: string; item: PendingComposerMessage; closing: boolean }> = [
    ...items.map((item) => ({ key: item.id, item, closing: false })),
    ...leaving
      .filter((item) => !items.some((current) => current.id === item.id))
      .map((item) => ({ key: `leaving-${item.id}`, item, closing: true })),
  ];
  if (rows.length === 0) return null;
  const rowDisabled = Boolean(busy) || !onAction;
  return (
    <div className="composer-outbox" role="list" aria-label={t("chat.pendingMessages")}>
      {rows.map(({ key, item, closing }) => (
        <div className={`composer-outbox-row-clip${closing ? " is-closing" : ""}`} key={key} aria-hidden={closing || undefined}>
          <div className={`composer-outbox-row${closing ? " is-leaving" : ""}`} role="listitem" aria-busy={closing ? undefined : busy === item.id}>
            <svg className="composer-outbox-mark" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 4v10a3 3 0 0 0 3 3h11M15 13l4 4-4 4M9 5h8M9 9h5" />
            </svg>
            {/* A closing ghost carries the row's words and its height, and nothing it is allowed
                to do: its Send now / edit / delete belong to a row the server already claimed, and
                a second control with the same name would answer a click that has no target. */}
            {closing ? (
              <span className="composer-outbox-preview">{item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 })}</span>
            ) : (
              <>
                <button className="composer-outbox-preview" type="button" title={item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 })}
                  aria-label={t("chat.editQueuedMessage") + ": " + (item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 }))}
                  disabled={rowDisabled} onClick={() => void act(item.id, "edit")}>
                  {item.message || t("chat.queuedImages", { count: item.images?.length ?? 0 })}
                  {item.message && Boolean(item.images?.length) && <span className="composer-outbox-image-count"> · {t("chat.queuedImages", { count: item.images!.length })}</span>}
                </button>
                <div className="composer-outbox-actions">
                  <button className="composer-outbox-send" type="button" title={t("chat.sendQueuedNowTitle")} aria-label={t("chat.sendQueuedNow")} disabled={rowDisabled} onClick={() => void act(item.id, "send")}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5v7a3 3 0 0 0 3 3h12M14 10l5 5-5 5" /></svg>
                    <span className="composer-outbox-send-label">{t("chat.sendQueuedNow")}</span>
                  </button>
                  <button type="button" title={t("chat.editQueuedMessage")} aria-label={t("chat.editQueuedMessage")} disabled={rowDisabled} onClick={() => void act(item.id, "edit")}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15z" /></svg>
                  </button>
                  <button type="button" title={t("chat.deleteQueuedMessage")} aria-label={t("chat.deleteQueuedMessage")} disabled={rowDisabled} onClick={() => void act(item.id, "delete")}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" /></svg>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
