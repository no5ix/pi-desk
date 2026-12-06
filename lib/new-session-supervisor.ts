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
 *
 * The written choice belongs to a **draft**. A new-session page that opens with no saved prompt and
 * no attachment has no draft to carry a switch-off, so its dot is on and `resolveNewSessionSupervisor`
 * clears the stale choice; a page that opens onto the prompt the reader left keeps the choice they
 * made for that prompt.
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

/** Take the standing choice away: the browser goes back to the default (on). */
export function clearNewSessionSupervisorChoice(): void {
  removePref(APP_PREF_KEYS.newSessionSupervisor);
}

/**
 * The fresh composer keys this page has resolved a choice for. A resolved key keeps the reader's
 * flip: the dot unmounts when a page overlay opens, and a remount that re-decided the choice would
 * erase the switch-off the reader just made on the very page they are about to send from.
 *
 * Bounded and oldest-out: a page mints a composer id of its own each time it opens, so an unbounded
 * set is a string leak in a shell that stays open for days. The guard only ever needs the recent keys
 * — the composer the reader is standing in is the newest one.
 */
const RESOLVED_DRAFT_KEYS_MAX = 16;
const resolvedDraftKeys = new Set<string>();

function rememberResolvedDraftKey(draftKey: string): void {
  resolvedDraftKeys.delete(draftKey);
  resolvedDraftKeys.add(draftKey);
  while (resolvedDraftKeys.size > RESOLVED_DRAFT_KEYS_MAX) {
    const oldest = resolvedDraftKeys.values().next().value;
    if (oldest === undefined) break;
    resolvedDraftKeys.delete(oldest);
  }
}

/**
 * The choice for the fresh composer keyed by `draftKey`, decided once per composer.
 *
 * The stored choice belongs to a **draft**: it is what the reader switched off while composing a
 * prompt they meant to finish later, so a page that opens onto that prompt opens onto that choice.
 * A page that opens onto **nothing** — no saved prompt, no attachment — carries no such choice, and
 * the reader asked that it be supervised: the stale `off` left by a draft that is gone is cleared,
 * so the dot, the Send disc's ink, and the `supervisor` field that mints the conversation (all read
 * through `readNewSessionSupervisor`) answer from one record and agree on **on**.
 */
export function resolveNewSessionSupervisor(draftKey: string, hasSavedDraft: boolean): boolean {
  if (hasSavedDraft) return readNewSessionSupervisor();
  if (resolvedDraftKeys.has(draftKey)) return readNewSessionSupervisor();
  rememberResolvedDraftKey(draftKey);
  clearNewSessionSupervisorChoice();
  return NEW_SESSION_SUPERVISOR_DEFAULT;
}
