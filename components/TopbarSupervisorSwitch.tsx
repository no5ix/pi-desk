"use client";
import { useEffect } from "react";
import { useConversationSupervisor } from "@/hooks/useConversationSupervisor";
import { useI18n } from "@/hooks/useI18n";

/**
 * The conversation header's **supervisor switch**: the dot in front of the session title.
 *
 * It is a dot, not a labelled chip, because the header's band is 38px and the title is the
 * row's only label: a word here would be the second label in a band that has room for one.
 * It sits on the **title's own row** — `components/AppShell.tsx` renders it inside
 * `.app-topbar-title-line`, ahead of the title's text — so the dot rides the session name's line
 * and is centred on its text. The band's vertical centre is the row of chips under the name; a
 * control that belongs to the name is never centred in that band.
 * The dot's ink is the file header's live-sync ink (`--success`) with the same halo, so the
 * app already has one colour for "this is live and watched", and its box is the session
 * title's own height (`--fs-small`, the token the title's font-size uses) — the dot is sized
 * by the label it stands in front of, so it reads as part of the title and not as a chip of
 * the row below. On a **pointer** it is a pixel smaller still (`calc(var(--fs-small) - 1px)`) and the
 * title's row carries the shift that puts its ink on the **project glyph's** column in the row under
 * it: the header's left edge is read as one vertical line down two rows, and a dot 5px left of the
 * folder icon floats beside that line. The **button** is wider and taller than the dot
 * (`.app-topbar-supervisor`): a 12px dot is not a target a thumb can hit, so the hit box is 24px and
 * 40px under a thumb, and its negative vertical margins keep that box from growing the title's line.
 * The size and the row's `margin-left` are one calculation — the ink's left edge is the hit box's
 * right edge less the dot — and the phone's tier keeps the 12px ink it was tuned on.
 *
 * On is the default, and it is the **absence of a record**: a conversation nobody has
 * switched off is supervised. Off means the app stops supervising this conversation on the
 * user's behalf — its finished runs announce nothing on the phone, over ntfy, or in
 * Notification Center, and a dialog it is parked on pushes no "waiting for you"
 * (`lib/task-completion-server.ts`) — and it stops the conversation being asked to audit its own
 * task and finish it (`lib/agent-supervisor.ts`). The chat itself is untouched: prompts, runs, tools
 * and the task card all keep working, because the switch is about being watched, not about working.
 *
 * The switch is **read live, at the instant of every decision**, so flipping it while the conversation
 * is running takes effect on that conversation's next decision and takes back a check the supervisor
 * had scheduled for it. The state is the server's and per conversation, so it survives a reload and
 * reaches every device attached to this app: the web process writes it, and the process that supervises
 * re-reads its file. `hooks/useConversationSupervisor.ts` is the browser's half of that state.
 *
 * The dot is **for a conversation the reader is in the middle of, and for one they are about to
 * start**. On the new-session page there is no session id — the server's supervision record is keyed by
 * that id, so there is nothing to write before the first prompt — and the dot switches the **browser's
 * in-memory choice** for the conversation about to be born (`lib/new-session-supervisor.ts`): it is
 * clickable from the moment the page opens, it is settled at once (a local answer needs no server), and
 * `hooks/useAgentSession.ts` hands the choice to `/api/agent/new`, which writes the real record for the
 * id the moment it exists. The dot is never inert: a reader who switched the supervisor off does not
 * want to start a supervised conversation because a prompt has not been sent yet. The choice is
 * ephemeral -- never persisted, always on by default -- so the page names the composer it is
 * answering for (`newSessionDraftKey`) and leaving the page forgets the switch-off: a page that
 * comes back is **on**.
 * A page (Settings,
 * Artifacts, Scheduled) names no conversation at all, so the dot is not rendered there.
 *
 * The ink the dot paints is published as `data-supervisor` on the document root, because the
 * composer's **Send disc wears the same ink** (`--composer-send-ink` in `app/native-theme.css`): the
 * dot is the app's one "this conversation is watched" mark and Send is the reader's act on that same
 * conversation, so the two are one colour by construction, on a phone exactly as on a desktop. The
 * root — not an ancestor of the composer — is what reaches every composer: the dock's card, the row's
 * edit card, the quote dialog's compact box and a side chat, some of which are portalled.
 *
 * And the supervisor is patient: it never acts in the middle of work. A run that ends while this
 * conversation's subagents are unsettled, or its background tasks are running, owes a check that is
 * taken when that work settles — the same question the announcer's quiet window answers, in the same
 * shape (`docs/agents/background-tasks.md` item 6).
 *
 * The dot takes the state's ink **immediately**, in the frame the click lands. A flip is applied to
 * the record at once and the dot paints the state it asked for, so the colour goes from the active
 * ink straight to the final one: no neutral middle and no crossfade between them, because the reader
 * reads a colour between the two as a third state ("it changes to black and then yellow and then
 * gray, which is weird"). What is still open is the **write**, and the dot says that the only way a
 * write says it: the ink stays the target's and the dot breathes (`data-saving`, `aria-busy`, the
 * `supervisor-dot-save-pulse` keyframes). Two states paint no ink at all: a conversation whose record
 * the app has not read yet (`data-pending`), so a silenced conversation never flashes supervision
 * yellow on a reload, and a flip the server never answered (`data-failed`), which rolls the dot back
 * to the record and wears the app's "this did not go through" ink — because the switch controls a
 * decision made in the **runtime** process, and a dot that lights on a write that never landed is a
 * switch that lies: "the supervisor is on, why did nothing come out?" becomes unanswerable.
 */
export function TopbarSupervisorSwitch({
  sessionId,
  newSessionDraftKey = null,
}: { sessionId: string | null; newSessionDraftKey?: string | null }) {
  const { t } = useI18n();
  const { on, synced, saving, failed, toggle } = useConversationSupervisor(sessionId, newSessionDraftKey);
  // A flip in flight is a request, not a state. The record's answer is applied at once, so the dot
  // paints the state the reader asked for in that same frame, and the breath marks the open write; the
  // ink is "not settled" only while the record has never been read, when there is no ink to paint.
  const pending = !synced || saving;
  // The ink the sheet paints, in the cascade's own order (`failed` over the not-yet-read record over
  // the record itself): published so the Send disc takes exactly the dot's background, in every state
  // of the row — a running subagent, running background tasks, the queue state, a disabled disc all
  // keep it. The dot's box never paints a state: a 24px plate around a 12px dot is a grey disc, so the
  // row's chips keep the washes and the dot keeps only the keyboard's focus ring.
  // The glyph names what is running; the background says whether the conversation is watched.
  const ink = failed ? "failed" : !synced ? "pending" : on ? "on" : "off";
  useEffect(() => {
    document.documentElement.dataset.supervisor = ink;
    return () => {
      delete document.documentElement.dataset.supervisor;
    };
  }, [ink]);
  return (
    <button
      type="button"
      className="app-topbar-supervisor"
      // Never inert. A conversation that does not exist yet has no server record to flip, so the click
      // writes the browser's standing choice for the conversation it is about to start, and the route
      // that mints the id writes that choice into the record with the id. The tip names which of the
      // two the reader is switching, because the promise is the same in both cases.
      data-pending={pending ? "true" : undefined}
      data-saving={saving ? "true" : undefined}
      data-failed={failed ? "true" : undefined}
      aria-pressed={on}
      aria-busy={saving || undefined}
      aria-label={t("topbar.supervisor")}
      title={t(saving
        ? "topbar.supervisorSaving"
        : failed
          ? "topbar.supervisorFailed"
          : sessionId === null
            ? on ? "topbar.supervisorNewOn" : "topbar.supervisorNewOff"
            : on ? "topbar.supervisorOn" : "topbar.supervisorOff")}
      onClick={() => {
        void toggle();
      }}
    />
  );
}
