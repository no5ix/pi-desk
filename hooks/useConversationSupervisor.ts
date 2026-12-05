"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { lastAppEventFrame, subscribeAppEvent } from "@/lib/app-events/bus";
import { conversationSupervisorEnabled, type SessionUiStateRequest } from "@/lib/session-ui-state-shared";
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
 */
export function useConversationSupervisor(sessionId: string | null): ConversationSupervisorApi {
  const { state, apply, noteRevision, refresh, synced, saving } = useSessionUiState();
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

  const enabled = sessionId === null ? true : conversationSupervisorEnabled(state, sessionId);
  const on = enabled && synced;

  const toggle = useCallback(() => {
    if (sessionId === null) return Promise.resolve(false);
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
  }, [apply, on, sessionId]);

  return useMemo(() => ({ enabled, on, synced, saving, failed, toggle }), [enabled, on, synced, saving, failed, toggle]);
}
