"use client";

// Which conversations are holding a Send Later prompt, for the rows that list them.
//
// A scheduled prompt is not in the session file: it is a `Once` task pointed at the conversation
// (`ScheduledTask.targetSessionId`, `lib/send-later.ts`), and the sidebar's rows come from disk. So
// the wait is derived from the Scheduled task list, and a row that is holding one wears the
// Scheduled page's clock in front of its title — the send is visible wherever the row is, not only
// in the chat's dashed bubble.
//
// A context, not a prop, for the same reason `BackgroundTasksRunningContext` is one: the row sits
// below the sidebar's project group, session tree, family and fold, and one more parameter down
// that trail (recursed by `SessionFamilyItem`, and repeated by the chats section and the search
// view, which render the same rows) would be plumbing for one small mark. A row asks for its own
// conversation. The map moves when a prompt is scheduled, cancelled, paused, or delivered — which
// is exactly when the mark is supposed to move.

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { SendLaterSessionMark } from "@/lib/sidebar-send-later";

/** `{ sessionId: mark }`, for the conversations with a prompt still waiting in them. */
const SendLaterWaitingContext = createContext<Map<string, SendLaterSessionMark>>(new Map());

export function SendLaterWaitingProvider({
  marks,
  children,
}: {
  marks: Map<string, SendLaterSessionMark>;
  children: ReactNode;
}) {
  const value = useMemo(() => marks, [marks]);
  return <SendLaterWaitingContext.Provider value={value}>{children}</SendLaterWaitingContext.Provider>;
}

/** The prompt one conversation is waiting for, or null when it waits for nothing. */
export function useSendLaterMarkFor(sessionId: string | undefined): SendLaterSessionMark | null {
  const marks = useContext(SendLaterWaitingContext);
  return sessionId ? marks.get(sessionId) ?? null : null;
}
