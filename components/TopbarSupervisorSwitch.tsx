"use client";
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
 * the row below. The **button** is wider and taller than the dot (`.app-topbar-supervisor`): a 12px
 * dot is not a target a thumb can hit, so the hit box is 24px and 40px under a thumb, and its
 * negative vertical margins keep that box from growing the title's line.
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
 * And the supervisor is patient: it never acts in the middle of work. A run that ends while this
 * conversation's subagents are unsettled, or its background tasks are running, owes a check that is
 * taken when that work settles — the same question the announcer's quiet window answers, in the same
 * shape (`docs/agents/background-tasks.md` item 6).
 *
 * The dot is **settled only when the server answered**. A flip is applied at once, so the dot breathes
 * in the neutral ink while the write is in flight (`data-saving`, `aria-busy`); when the answer lands
 * it takes the real state's ink. A flip the server never answered — the request queued behind the
 * page's long-lived streams, a runtime that restarted under it — rolls back to the server's state and
 * wears `data-failed`, because the switch controls a decision made in the **runtime** process: a dot
 * that lights green on a write that never landed is a switch that lies, and "the supervisor is on, why
 * did nothing come out?" becomes unanswerable.
 */
export function TopbarSupervisorSwitch({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const { on, synced, saving, failed, toggle } = useConversationSupervisor(sessionId);
  // A flip in flight is a request, not a state: the dot stays neutral and breathes until the server
  // answers, so the ink a reader trusts is always the ink the supervisor will read. `on` is the store's
  // own answer — the record, and only once the server has answered for it — so an unsettled dot wears
  // the neutral ink however the record reads, and a conversation the reader silenced never flashes green
  // on a reload.
  const pending = !synced || saving;
  return (
    <button
      type="button"
      className="app-topbar-supervisor"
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
          : on ? "topbar.supervisorOn" : "topbar.supervisorOff")}
      onClick={() => {
        void toggle();
      }}
    />
  );
}
