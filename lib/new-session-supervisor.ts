/**
 * The supervisor for a conversation that does not exist yet: the new-session page dot,
 * flipped before the reader has sent a first prompt.
 *
 * Supervision is a server record keyed by a session id (lib/session-ui-state.ts, read by
 * lib/agent-supervisor.ts and lib/task-completion-server.ts), so before the first prompt there
 * is no id to write it for. This is the browser answer for the conversation it is about to
 * start, and hooks/useAgentSession.ts carries it in the body that creates the session so
 * /api/agent/new writes the record the moment it names the id -- the conversation is
 * supervised, or not, from its first run, and the dot never promises something the record denies.
 *
 * The choice is ephemeral: kept in memory only, never written to a pref, never to
 * pi-desk-conf.json. Supervision is always on for a new session by default, and a switch-off is
 * a choice about the composer the reader is standing in. Starting the session carries the
 * choice into the record; leaving the new-session page (to another session or to a page such as
 * Scheduled) forgets it, so the page always opens on and a stale switch-off can never survive
 * into the next conversation.
 */
export const NEW_SESSION_SUPERVISOR_DEFAULT = true;
/** The current page choice, or null while nothing has been flipped: on is the absence of a choice. */
let current: boolean | null = null;
/** What a conversation started from this browser will be born with. */
export function readNewSessionSupervisor(): boolean {
  return current ?? NEW_SESSION_SUPERVISOR_DEFAULT;
}
/** Record the reader flip for the composer on screen. */
export function writeNewSessionSupervisor(enabled: boolean): void {
  current = enabled;
}
/** Forget the current page choice: the next page opens on, as every new session does. */
export function clearNewSessionSupervisorChoice(): void {
  current = null;
}
