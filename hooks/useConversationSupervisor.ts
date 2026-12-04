"use client";

import { useCallback, useEffect, useMemo } from "react";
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
 */
export function useConversationSupervisor(sessionId: string | null): ConversationSupervisorApi {
  const { state, apply, noteRevision, refresh, synced } = useSessionUiState();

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

  const toggle = useCallback(() => {
    if (sessionId === null) return Promise.resolve(false);
    const request: SessionUiStateRequest = {
      action: "set-supervisor",
      ids: [sessionId],
      supervisor: !enabled,
    };
    return apply(request);
  }, [apply, enabled, sessionId]);

  return useMemo(() => ({ enabled, synced, toggle }), [enabled, synced, toggle]);
}
