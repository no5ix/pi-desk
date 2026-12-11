/**
 * The session rows of a sidebar project group, as a tree (#237).
 *
 * Only subagent runs and side chats nest under the session that started them, and
 * the supervisor's evaluator nests under the worker it judges; a fork is a row of
 * its own beside its source, so folding the source never hides it. A fork's own
 * subagents nest under the fork.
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
 * counts as running and leads the list under the pins. */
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

export function countTreeDescendants(node: SessionTreeNode): number {
  return node.children.reduce((total, child) => total + 1 + countTreeDescendants(child), 0);
}

/** How many of this row's subagent runs are live right now.
 *
 * The row's fold toggle counts runs and side chats together and leads with the
 * subagent head; the header's running bucket breathes, and the row breathes with
 * it while a delegated run of *this* session is going (`countSubagents` in
 * `components/TopbarSubagents.tsx` reads the same two sources: the live running
 * set first, then the relation's own `running` / `queued`).
 *
 * A live side chat is not counted. It is a conversation the user drives, never a
 * run the session is waiting on — the same rule that keeps it out of the
 * composer's Stop (`components/ChatInput.subagent-stop.test.mjs`) — and its own
 * row already leads with the running spinner. Nested runs count: a run under a
 * run is still the family's live work, and the folded row says what it holds. */
export function countRunningSubagentRuns(
  node: SessionTreeNode,
  runningIds: ReadonlySet<string>,
): number {
  let live = 0;
  for (const child of node.children) {
    const relation = child.session.relation;
    if (relation?.kind === "subagent"
      && (runningIds.has(child.session.id) || relation.status === "running" || relation.status === "queued")) {
      live += 1;
    }
    live += countRunningSubagentRuns(child, runningIds);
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

  // Only subagent runs, side chats and the supervisor's evaluator nest under
  // their parent (#237): a fork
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

  // Sort each level by modified desc
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => b.session.modified.localeCompare(a.session.modified));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

