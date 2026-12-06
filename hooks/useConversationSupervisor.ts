"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { lastAppEventFrame, subscribeAppEvent } from "@/lib/app-events/bus";
import { conversationSupervisorEnabled, type SessionUiStateRequest } from "@/lib/session-ui-state-shared";
import { NEW_SESSION_SUPERVISOR_DEFAULT, resolveNewSessionSupervisor, writeNewSessionSupervisor } from "@/lib/new-session-supervisor";
import { hasStoredDraftAttachments, hasStoredDraftContent } from "@/lib/draft-store";
import { useSessionUiState } from "./useSessionUiState";

/** The `running` topic's frame, as this tab hears it. */
type RunningFrame = { type?: string; sessionUiStateRevision?: number | null };

export interface ConversationSupervisorApi {
  /**
   * Whether this conversation's supervisor is on. On is the **absence of a record**, so a
   * conversation the server has never been told otherwise about reads as on.
   */
  enabled: boolean;
  /** True once the server's state has been adopted, so the dot is not painted from an empty state. */
  synced: boolean;
  /**
   * What the dot shows: the record, and only once the server has answered for it. Until the first read
   * lands this is false however the record reads, because an empty state says every conversation is on
   * and a conversation the reader silenced would flash green on every reload.
   */
  on: boolean;
  /**
   * True while a flip the server has not answered is in flight. The dot is moving, not settled: the
   * value on screen is this tab's request, and the server has not confirmed it. A write that hangs
   * behind the page's streams ends at its deadline, so this never sticks.
   */
  saving: boolean;
  /**
   * True when the last flip did not reach the server. The dot then shows the server's real state, and
   * says the flip was not confirmed — the switch never quietly claims a supervision the process that
   * supervises never received.
   */
  failed: boolean;
  /** Flip the switch: applied locally at once, then POSTed. Resolves to whether the server accepted it. */
  toggle(): Promise<boolean>;
}

/**
 * The new-session page's half of the switch: the choice for a conversation that has **no id yet**.
 *
 * Supervision is a per-conversation record on the server, keyed by a session id, and the new-session
 * page has no id to key it by — so this is the browser's standing answer for the conversation it is
 * about to start. It is known at once (no server round trip, so never `pending`, `saving` or `failed`),
 * it survives a reload, and `hooks/useAgentSession.ts` hands it to `/api/agent/new`, which writes the
 * real record as soon as it names the id. Reading is deferred one step (an effect, after mount) so a
 * server render and the browser's first paint agree — the same reason every `localStorage` pref in
 * `lib/app-prefs.ts` is read after mount.
 *
 * The stored choice is the reader's answer **about a draft they left**: the dot switched off while a
 * prompt sat in the box is a choice about that prompt. So the page is told which composer it is
 * answering for (`newSessionDraftKey`), and the choice is adopted only when that composer opens onto
 * a saved prompt or attachment. A page that opens onto nothing has no such choice, is **on** (the
 * app's default), and the stale switch-off of the draft that is gone is cleared — so the dot, the
 * Send disc's ink and the field that mints the conversation all read one record and say the same
 * thing. A flip the reader makes after the page opened always stands: the dot unmounts when a page
 * overlay opens, and a remount never re-decides a key this page has already resolved.
 */
export function useNewSessionSupervisor(
  newSessionDraftKey: string | null = null,
): { enabled: boolean; toggle: () => boolean } {
  const [enabled, setEnabled] = useState(NEW_SESSION_SUPERVISOR_DEFAULT);
  const flippedRef = useRef(false);
  // The words are read in a **layout** effect, before the first paint: the dot's ink is also the
  // composer's Send ink, so a page that opens onto a saved prompt with the supervisor off must not
  // paint one frame of green first.
  useLayoutEffect(() => {
    if (!newSessionDraftKey) return;
    const key = newSessionDraftKey;
    let active = true;
    // Words are synchronous (memory, else the stored copy), so a page that opens onto a saved prompt
    // adopts its choice on this tick. The bytes are IndexedDB, so a draft that is only a screenshot
    // is answered one step later — and only then is a page found empty allowed to clear the choice,
    // never before the pictures are known.
    const hasSavedText = hasStoredDraftContent(key);
    if (hasSavedText && !flippedRef.current) setEnabled(resolveNewSessionSupervisor(key, true));
    void hasStoredDraftAttachments(key)
      .then((hasSavedAttachments) => {
        if (!active || flippedRef.current) return;
        setEnabled(resolveNewSessionSupervisor(key, hasSavedText || hasSavedAttachments));
      })
      .catch(() => {
        // A byte store that will not open (private mode, a blocked API) says nothing about the draft.
      });
    return () => {
      active = false;
    };
  }, [newSessionDraftKey]);
  const toggle = useCallback(() => {
    const next = !enabled;
    flippedRef.current = true;
    setEnabled(next);
    writeNewSessionSupervisor(next);
    return next;
  }, [enabled]);
  return { enabled, toggle };
}

/**
 * The conversation header's supervisor switch (`components/TopbarSupervisorSwitch.tsx`).
 *
 * The state is the server's, in `pi-web-session-state.json` beside the sidebar's pins
 * (`lib/session-ui-state.ts`), because the thing it controls is the **server's** announcement
 * of a finished run: a switch flipped on the phone has to mute the desktop's notifications, and
 * a browser reload must not restore a conversation the reader just silenced. Reads and writes
 * go through `useSessionUiState`, the same store the sidebar's pins use, so the optimistic
 * write, the rollback, and the revision chase are one implementation and not a second copy.
 *
 * News of a switch flipped in another window arrives on the browser's one shared app-events
 * stream (the `running` topic carries the state's revision), never a stream of this dot's own:
 * a page's long-lived streams are the browser's whole connection budget. The last frame is read
 * at mount too, because a subscriber that mounts after the stream's leader opened receives no
 * snapshot of its own.
 *
 * The dot's two in-between states come from the same store: `saving` while a flip is unanswered,
 * `failed` when one was not. What this switch controls is the **runtime's** decision at a run's end, so
 * a dot that lights green on a write that never landed is a switch that lies: the conversation gets no
 * supervision and no notice, and the log says nothing. The write is bounded
 * (`SESSION_UI_STATE_REQUEST_TIMEOUT_MS`), the dot shows the server's answer, and a flip that did not
 * land says so.
 *
 * With **no conversation** (`sessionId === null`, the new-session page) the switch is not inert: a reader
 * who switched the supervisor off does not want to start a supervised conversation just because the
 * session id is not minted yet. The dot then reads and writes `useNewSessionSupervisor()` — the
 * browser's standing choice for the conversation about to be born — and nothing is POSTed, because there
 * is no id to write a record for. Once the conversation exists the dot is back to the server's record
 * for that id, which `/api/agent/new` seeded from this same choice. The page hands over its fresh
 * composer's key (`newSessionDraftKey`) so the standing choice is read for the draft it belongs to:
 * a page with no saved prompt and no attachment has no such choice and is on.
 */
export function useConversationSupervisor(
  sessionId: string | null,
  newSessionDraftKey: string | null = null,
): ConversationSupervisorApi {
  const { state, apply, noteRevision, refresh, synced: serverSynced, saving: serverSaving } = useSessionUiState();
  const nextConversation = useNewSessionSupervisor(newSessionDraftKey);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const frame = lastAppEventFrame("running") as RunningFrame | null;
    if (frame) noteRevision(frame.sessionUiStateRevision);
    return subscribeAppEvent("running", {
      onEvent: (event) => noteRevision((event as RunningFrame).sessionUiStateRevision),
      // The stream reconnected: anything missed while it was down is re-read.
      onOpen: () => {
        void refresh();
      },
    });
  }, [noteRevision, refresh]);

  const enabled = sessionId === null
    ? nextConversation.enabled
    : conversationSupervisorEnabled(state, sessionId);
  // A conversation with no id has a local answer that needs no server, so it is settled the moment
  // it is read; the dot paints its ink and takes the next click.
  const synced = sessionId === null ? true : serverSynced;
  const saving = sessionId === null ? false : serverSaving;
  const on = enabled && synced;

  const toggle = useCallback(() => {
    if (sessionId === null) return Promise.resolve(nextConversation.toggle());
    setFailed(false);
    const request: SessionUiStateRequest = {
      action: "set-supervisor",
      ids: [sessionId],
      // The flip is the inverse of **what the reader sees**, not the inverse of a record this page may
      // not have read yet. `!enabled` reads the empty state as "on" — it says every conversation is on —
      // so the first click of a page whose read failed or had not landed sent "off" to the conversation
      // the reader was switching on, muting it with the gesture meant to unmute it. `on` is the dot's own
      // answer — the record, and only once the server has answered for it — so an unsettled dot flips to
      // on and a settled one flips from its record.
      supervisor: !on,
    };
    return apply(request).then((ok) => {
      // The store rolled the local state back to the server's answer, so `enabled` is already what
      // the process that supervises will read. `failed` is the sentence that says the flip was the
      // reader's gesture, not the app's answer.
      setFailed(!ok);
      return ok;
    });
  }, [apply, nextConversation, on, sessionId]);

  return useMemo(() => ({ enabled, on, synced, saving, failed, toggle }), [enabled, on, synced, saving, failed, toggle]);
}
