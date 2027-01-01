/**
 * The session rows of a sidebar project group, as a tree (#237).
 *
 * Subagent runs, side chats, supervisor evaluator forks, and the permission Sentinel
 * nest under the worker or session that owns them. Ordinary user-created forks remain
 * independent rows beside their source, so folding the source never hides them.
 */

import { isHiddenRelation } from "./session-family";
import { skillExpansionToCommand } from "./slash-display";
import type { SessionInfo } from "./types";

export interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

export function treeContainsSession(node: SessionTreeNode, sessionId: string): boolean {
  return node.session.id === sessionId || node.children.some((child) => treeContainsSession(child, sessionId));
}

/** Live right now: this row's session, or a run nested under it, is running.
 *
 * A project group's running chip counts these rows, and the preview window keeps them all
 * visible — a running subagent is only reachable through its parent's row, so the family
 * counts as running and leads the list under the pins. The fold toggle's breathing number
 * (`countRunningFamilySessions`) reads the same live set. */
export function treeHasRunningSession(node: SessionTreeNode, runningIds: ReadonlySet<string>): boolean {
  return runningIds.has(node.session.id) || node.children.some((child) => treeHasRunningSession(child, runningIds));
}

/** A result to read: this row's session, or a run nested under it, is unread.
 *
 * An unread row is an answer the user has not opened, so it leads the completed rows. It sits
 * below live work and below a conversation holding a scheduled prompt: a running row has nothing
 * to read yet, and a prompt waiting for its moment is the thing the reader asked the app to do. */
export function treeHasUnreadSession(node: SessionTreeNode, unreadIds: ReadonlySet<string>): boolean {
  return unreadIds.has(node.session.id) || node.children.some((child) => treeHasUnreadSession(child, unreadIds));
}

/** The row waits on a scheduled prompt: it is one (a synthetic Send Later row), or it, or a run
 * under it, is the target of a prompt that has not arrived.
 *
 * The row wears the Scheduled page's clock for the same fact (components/SendLaterWaitingContext.tsx),
 * and the tier puts it under the live rows and above the completed ones: the conversation is not
 * finished, it is parked until its moment. */
export function treeHasSendLaterSession(node: SessionTreeNode, sendLaterIds: ReadonlySet<string>): boolean {
  if (node.session.sendLater !== undefined) return true;
  return sendLaterIds.has(node.session.id) || node.children.some((child) => treeHasSendLaterSession(child, sendLaterIds));
}

/** How many sessions are collapsed under this row, of every kind.
 *
 * The row's fold toggle counts subagent runs, side chats, the supervisor's
 * evaluator, and the Sentinel together and leads with the family's own mark (`FamilyStackIcon`). */
export function countTreeDescendants(node: SessionTreeNode): number {
  return node.children.reduce((total, child) => total + 1 + countTreeDescendants(child), 0);
}

/** How many of this row's collapsed sessions are live right now.
 *
 * Every kind counts — a delegated subagent run, a side chat the reader drives, the supervisor evaluator,
 * and the Sentinel reviewing a permission request — because the mark is the family's own, and what
 * it says is "work is going under this row": the head breathes on the same 1.6s cycle as the
 * header's running bucket and the composer's Stop (`.agent-status-icon--pulse`).
 *
 * The rule used to skip live side chats, because the head was the subagent robot and its number
 * was the header's *subagent* count, the count the composer's Stop acts on — and a side chat is
 * in none of those. It is in none of them still: the composer's Stop (`ChatInput.subagent-stop.test.mjs`)
 * and `components/TopbarSubagents.tsx` keep their own two sources, so a side chat is never a run
 * the conversation is waiting on there. Only the family's mark changed.
 *
 * Nested runs count: a run under a run is still the family's live work, and the folded row says
 * what it holds. A subagent's own file status answers for a run the runtime no longer reports
 * (`running` / `queued`); the evaluator carries its own mark for the same reason (`inspecting`:
 * the brief is delivered and the verdict answer is not written yet, the fact the chat prints
 * `Waiting for model…` over); a side chat and the Sentinel have no status of their own, so only the
 * live set answers for them. The parent's own run is never one of its children's. */
export function countRunningFamilySessions(
  node: SessionTreeNode,
  runningIds: ReadonlySet<string>,
): number {
  let live = 0;
  for (const child of node.children) {
    const relation = child.session.relation;
    const running = runningIds.has(child.session.id)
      || (relation?.kind === "subagent" && (relation.status === "running" || relation.status === "queued"))
      || (relation?.kind === "evaluator" && relation.inspecting === true);
    if (running) live += 1;
    live += countRunningFamilySessions(child, runningIds);
  }
  return live;
}

/** The name a session row shows (SessionItem's title, without a side chat's number). */
export function sessionRowTitle(session: SessionInfo): string {
  const firstMessage = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  return session.name || firstMessage.slice(0, 50) || session.id.slice(0, 12);
}

export function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Subagent runs, side chats, the supervisor evaluator, and Sentinel sessions nest
  // under their parent (#237): a fork
  // is a row of its own beside its source, marked with the fork glyph, so
  // folding the source never hides it. Build the parent chains of those only,
  // so a missing ancestor still resolves to the nearest one that is listed.
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (isHiddenRelation(s.relation)) parentOf.set(s.id, s.relation.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by modified desc. Evaluator siblings are the exception: their transcript
  // timestamps change when they answer, but the sidebar keeps them in the order they were created.
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => b.session.modified.localeCompare(a.session.modified));
    const evaluators = nodes
      .filter((node) => node.session.relation?.kind === "evaluator")
      .sort((a, b) => a.session.created.localeCompare(b.session.created) || a.session.id.localeCompare(b.session.id));
    let evaluatorIndex = 0;
    for (let index = 0; index < nodes.length; index += 1) {
      if (nodes[index].session.relation?.kind === "evaluator") {
        nodes[index] = evaluators[evaluatorIndex++];
      }
    }
    nodes.forEach((node) => sort(node.children));
  };
  sort(roots);
  return roots;
}

/**
 * Carry provisional session rows through catalogue refreshes, even after the selected
 * session changes and the shell stops passing that row as optimisticSession.
 * The server's empty scan is not authoritative until the transcript has a message.
 */
export function retainOptimisticSessionRows(
  sessions: SessionInfo[],
  previous: SessionInfo[],
): SessionInfo[] {
  return previous.reduce(
    (current, session) => session.transient ? includeOptimisticSession(current, session) : current,
    sessions,
  );
}

/** Include a just-created conversation until the server's session scan catches up. */
export function includeOptimisticSession(
  sessions: SessionInfo[],
  optimisticSession: SessionInfo | null | undefined,
): SessionInfo[] {
  if (!optimisticSession) return sessions;
  const existingIndex = sessions.findIndex((session) => session.id === optimisticSession.id);
  if (existingIndex < 0) return [...sessions, optimisticSession];

  const existing = sessions[existingIndex];
  // The first disk scan can discover the session ID before it can see the prompt
  // that created it. Keep the optimistic title/count in the row the sidebar
  // actually renders; merely suppressing a duplicate leaves the stale "(no
  // messages)" server row in front of the user.
  if (
    optimisticSession.transient
    && optimisticSession.firstMessage.trim().length > 0
    && optimisticSession.firstMessage !== "(no messages)"
    && existing.messageCount === 0
  ) {
    // Send Later sessions intentionally have zero transcript messages. Once their
    // provisional title has been merged into the catalogue row, repeating the same
    // merge must preserve the array identity: the caller runs this from an effect
    // driven by optimisticSession, and a fresh array can feed a parent/child update loop.
    if (
      existing.firstMessage === optimisticSession.firstMessage
      && existing.messageCount === optimisticSession.messageCount
      && existing.transient === true
    ) return sessions;

    const merged = {
      ...optimisticSession,
      ...existing,
      firstMessage: optimisticSession.firstMessage,
      messageCount: optimisticSession.messageCount,
      transient: true,
    };
    const result = [...sessions];
    result[existingIndex] = merged;
    return result;
  }
  return sessions;
}
