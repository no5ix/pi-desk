import { APP_PREF_KEYS, getPref, removePref, setPref } from "./app-prefs";

/**
 * The supervisor for a conversation that **does not exist yet**: the new-session page's dot, flipped
 * before the reader has sent a first prompt.
 *
 * Supervision is a **server** record keyed by a session id (`lib/session-ui-state.ts`, read by the
 * runtime's `lib/agent-supervisor.ts` and by `lib/task-completion-server.ts`), so before the first
 * prompt there is no id to write it for. This is the browser's standing answer for the conversation
 * it is about to start, and `hooks/useAgentSession.ts` carries it in the body that creates the session
 * so `/api/agent/new` writes the record the moment it names the id — the conversation is supervised,
 * or not, from its first run, and the dot's ink never promises something the record denies.
 *
 * On is the default, and on is the **absence of a record** here exactly as on the server: only a
 * switched-off choice is written. A browser that never touched the dot supervises the conversations
 * it starts, and clearing the choice is a remove, not a write of `true`.
 */
export const NEW_SESSION_SUPERVISOR_DEFAULT = true;

/** What a conversation started from this browser will be born with. */
export function readNewSessionSupervisor(): boolean {
  // Anything but the one stored word is the default, so a corrupt value can never mute a conversation.
  return getPref(APP_PREF_KEYS.newSessionSupervisor) === "false" ? false : NEW_SESSION_SUPERVISOR_DEFAULT;
}

/** Record the reader's choice for the conversations this browser goes on to start. */
export function writeNewSessionSupervisor(enabled: boolean): void {
  if (enabled) removePref(APP_PREF_KEYS.newSessionSupervisor);
  else setPref(APP_PREF_KEYS.newSessionSupervisor, "false");
}
