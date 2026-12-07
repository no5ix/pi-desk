import type { SessionFamily } from "./session-family";

/**
 * The sets a sidebar list reads to place a row: the pins the user set, the unread results, the
 * live work, the conversations holding a Send Later prompt. All four are per-list state the
 * sidebar already holds.
 */
export interface SidebarPreviewState {
  pinnedIds: ReadonlySet<string>;
  unreadIds?: ReadonlySet<string>;
  runningIds?: ReadonlySet<string>;
  /** Conversations holding a Send Later prompt that has not arrived yet. */
  sendLaterIds?: ReadonlySet<string>;
}

/** Tier 0: a pin the user put at the top. */
export const PREVIEW_TIER_PINNED = 0;
/** Tier 1: live work — the row's turn running, a run nested under it, background tasks not finished. */
export const PREVIEW_TIER_RUNNING = 1;
/** Tier 2: a conversation the reader is still holding a scheduled prompt in. */
export const PREVIEW_TIER_SEND_LATER = 2;
/** Tier 3: a finished row with output the user has not read yet. */
export const PREVIEW_TIER_UNREAD = 3;
/** The last tier: nothing waits on the row — a completed conversation, ordered by recency. */
export const PREVIEW_TIER_PLAIN = 4;

/** How the predicates answer for one row (a project group's tree node, a chat family). */
export interface PreviewPredicates<T> {
  isPinned: (item: T) => boolean;
  isUnread: (item: T) => boolean;
  isRunning: (item: T) => boolean;
  /** Optional: a list with no scheduled-prompt signal leaves that tier unused. */
  isSendLater?: (item: T) => boolean;
}

/**
 * A row's place in the sidebar's preview window, in order:
 * 0 a pin the user put at the top, 1 live work, 2 a conversation holding a Send Later
 * prompt, 3 a finished row with unread output, 4 everything else (recency).
 *
 * The order answers one question — *what is the reader waiting for?* — so a conversation that is
 * mid-flight leads a conversation whose prompt merely has not fired yet, and both lead a
 * conversation that has simply finished. An unread row that is *still running* belongs to the
 * running tier: it has no result to read yet. Recency orders *inside* a tier, never across one —
 * a plain row active a minute ago sits below a run that started a quarter of an hour ago.
 */
export function previewTier<T>(item: T, { isPinned, isRunning, isSendLater, isUnread }: PreviewPredicates<T>): number {
  if (isPinned(item)) return PREVIEW_TIER_PINNED;
  if (isRunning(item)) return PREVIEW_TIER_RUNNING;
  if (isSendLater?.(item)) return PREVIEW_TIER_SEND_LATER;
  if (isUnread(item)) return PREVIEW_TIER_UNREAD;
  return PREVIEW_TIER_PLAIN;
}

/**
 * The rows in preview order — pins, running rows, rows holding a scheduled prompt, unread
 * results, the rest — with every tier keeping the order it was given (`Array.prototype.sort` is
 * stable, so a list already in recency order stays in it inside its tier).
 */
export function previewOrder<T>(items: readonly T[], predicates: PreviewPredicates<T>): T[] {
  const tierOf = new Map<T, number>();
  for (const item of items) tierOf.set(item, previewTier(item, predicates));
  return [...items].sort((a, b) => (tierOf.get(a) ?? 0) - (tierOf.get(b) ?? 0));
}

/**
 * The rows the preview window must always show: a pin, live work, a conversation holding a
 * scheduled prompt, an unread result. The order and the window size come from the same tier rule,
 * so the two can never drift apart.
 */
export function previewRowIsAlwaysVisible<T>(item: T, predicates: PreviewPredicates<T>): boolean {
  return previewTier(item, predicates) < PREVIEW_TIER_PLAIN;
}

/** The pinned items first, each part in its given order (a project's pinned sessions, S2). */
export function pinnedFirst<T>(items: readonly T[], isPinned: (item: T) => boolean): T[] {
  return [...items.filter(isPinned), ...items.filter((item) => !isPinned(item))];
}

/**
 * Add the row the window must show even though its rules did not place it (the session the
 * user has open), giving up a row of recency to make room.
 *
 * The window used to drop its **last** row, which is the lowest-priority row it holds. When
 * pins, unread results and live work already fill the window, that last row is one of them:
 * an open project's unread row vanished from under the pins while the project's header kept
 * counting it, so the sidebar showed a chip with no row behind it. A recency row is given up
 * first, and when every row in the window is always-visible the window grows by one — a
 * rescue never buries what the user pinned, left unread, or is waiting on.
 *
 * `alwaysVisibleInWindow` is how many of `rows` are tier < {@link PREVIEW_TIER_PLAIN}.
 */
export function appendRescuedRow<T>(rows: readonly T[], row: T, alwaysVisibleInWindow: number): T[] {
  const keep = Math.max(
    rows.length - 1,
    Math.min(Math.max(alwaysVisibleInWindow, 0), rows.length),
  );
  return [...rows.slice(0, keep), row];
}

/** A family is live when its own session, or a run under it, is running. */
export function familyHasRunningSession(
  family: { root: { id: string }; subagents: readonly { id: string }[] },
  runningIds: ReadonlySet<string> | undefined,
): boolean {
  return !!runningIds && (
    runningIds.has(family.root.id)
    || family.subagents.some((session) => runningIds.has(session.id))
  );
}

/** A family has a result to read when its own session, or a run under it, is unread. */
export function familyHasUnreadSession(
  family: { root: { id: string }; subagents: readonly { id: string }[] },
  unreadIds: ReadonlySet<string> | undefined,
): boolean {
  return !!unreadIds && (
    unreadIds.has(family.root.id)
    || family.subagents.some((session) => unreadIds.has(session.id))
  );
}

/**
 * A family is holding a Send Later prompt when the row is one (a synthetic row whose conversation
 * has no file yet, marked by its own `sendLater`), when the session itself is the prompt's target,
 * or when a run under it is. The ids come from `sendLaterSessionMarks` (lib/sidebar-send-later.ts).
 */
export function familyHasSendLaterSession(
  family: { root: { id: string; sendLater?: unknown }; subagents: readonly { id: string; sendLater?: unknown }[] },
  sendLaterIds: ReadonlySet<string> | undefined,
): boolean {
  const waits = (session: { id: string; sendLater?: unknown }) =>
    session.sendLater !== undefined || (sendLaterIds?.has(session.id) ?? false);
  return waits(family.root) || family.subagents.some(waits);
}

/** The predicates the Chats list uses for one family, from the sidebar's sets. */
export function chatFamilyPredicates(state: SidebarPreviewState): PreviewPredicates<SessionFamily> {
  return {
    isPinned: (family) => state.pinnedIds.has(family.root.id),
    isUnread: (family) => familyHasUnreadSession(family, state.unreadIds),
    isRunning: (family) => familyHasRunningSession(family, state.runningIds),
    isSendLater: (family) => familyHasSendLaterSession(family, state.sendLaterIds),
  };
}

/**
 * How the sidebar's Chats section orders its chats: pins first, then the running chats, then the
 * chats holding a Send Later prompt, then the chats with an unread answer, then by how recently
 * they were active. Rows already show their own relative time, so there are no date groups.
 */
export function orderChatFamilies(
  families: readonly SessionFamily[],
  state: SidebarPreviewState,
): SessionFamily[] {
  const byRecency = [...families].sort((a, b) => b.latestModified.localeCompare(a.latestModified));
  return previewOrder(byRecency, chatFamilyPredicates(state));
}

/** Toggle one id in an id set, returning a new set (React state friendly). */
export function toggleId(ids: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(ids);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}
