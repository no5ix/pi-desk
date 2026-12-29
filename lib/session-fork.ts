import { randomBytes, randomUUID } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { forkSessionName, sessionDisplayTitle } from "./session-fork-name";
import { scanSessionFileInfo } from "./session-list-scanner";
import { readSubagentRun } from "./subagents";
import { SIDE_SESSION_NAME } from "./session-family";
import { createSessionToolSelectionEntry, readSessionToolSelection, TOOL_SELECTION_TYPE } from "./session-tool-selection";
import { createSideBoundaryEntry, createSideMetadataEntry, readSideRelation } from "./side-session";
import { extractSystemPromptFromEntries, readEffectiveSystemPromptSnapshotByReference, readEffectiveSystemPromptSnapshotForBranch, writeEffectiveSystemPromptSnapshot } from "./effective-system-prompt.ts";
import type { SessionEntry } from "./types";

/**
 * The sidebar's Fork: pi's `/clone` (a copy of the current branch, positioned
 * at its leaf) done on disk, so it never needs, starts or touches an
 * AgentSession and works while the source runs. Unlike `/clone`, the copy is
 * named: the source's title plus a short random suffix (session-fork-name.ts).
 */

export type SessionForkRefusal = "not_found" | "unsaved" | "empty" | "subagent" | "side";

export class SessionForkError extends Error {
  readonly code: SessionForkRefusal;

  constructor(code: SessionForkRefusal, message: string) {
    super(message);
    this.name = "SessionForkError";
    this.code = code;
  }
}

/** The session list's first message for a session with no user text (scanSessionFileInfo()). */
const NO_USER_TEXT = "(no messages)";

/**
 * The title the sidebar shows for the source, read as the session list reads
 * its row: the newest `session_info` name in the file, else its first user
 * message. Null when the source has neither (shell-only, or only images from
 * its user): the list's "(no messages)" placeholder is no title to keep, and
 * the copy is left unnamed, to take its first real message as pi's `/clone`
 * would. Undefined when the file cannot be read (not written yet) or the
 * title is blank.
 */
export async function readForkSourceTitle(sourcePath: string): Promise<string | null | undefined> {
  const scanned = await scanSessionFileInfo(sourcePath);
  if (!scanned) return undefined;
  if (!scanned.name && scanned.firstMessage === NO_USER_TEXT) return null;
  return sessionDisplayTitle(scanned).trim() || undefined;
}

/**
 * Create a branch copy through the same SDK operation used by Branch in New Chat.
 * Keeping this seam shared makes the normal branch, side-chat fork, and other
 * branch-derived sessions use the same history-copy semantics.
 */
export function createBranchedSessionFromManager(manager: SessionManager, leafId: string): string | null {
  return manager.createBranchedSession(leafId) ?? null;
}

/**
 * Copies the branch that ends at the leaf into a new session file beside the
 * source (same directory and cwd, header `parentSession` = the source) and
 * names the copy after `sourceTitle` (readForkSourceTitle(); without one, or
 * with a blank one, after the source's id, as a row with no title shows it)
 * plus 4 random hex digits; `sourceTitle` null leaves the copy unnamed.
 * `liveLeafId` is an open wrapper's leaf (null: its leaf was reset before the
 * first entry); undefined means the file's own leaf, its last entry.
 *
 * Only entries already on disk are copied: pi appends each finished entry
 * synchronously in this process, so a run in progress contributes what it has
 * finished. Opens its own SessionManager, because createBranchedSession()
 * repoints the instance it runs on: never the cached reader of
 * openSessionManager() nor a wrapper's. The name is a `session_info` entry
 * appended on that instance, as a rename appends one, so only the copy gets
 * it. pi's open-time migration may rewrite an old-version source, as viewing
 * it does; the source is otherwise unchanged.
 */
export function forkSessionBranch(
  sourcePath: string,
  liveLeafId?: string | null,
  sourceTitle?: string | null,
): { sessionId: string; path: string; name: string | undefined } {
  return copySessionBranch(sourcePath, liveLeafId, (manager) => (sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || manager.getSessionId().slice(0, 12),
    randomBytes(2).toString("hex"),
    typeof manager.getHeader()?.parentSession === "string",
  )));
}

export const EVALUATOR_SESSION_META_TYPE = "pi-web:evaluator";

/** Read the worker relation from an evaluator fork's in-memory entries.
 *
 * The marker can be followed by a large amount of evaluator output, so a bounded
 * tail read of the JSONL is not sufficient while the evaluator is running. The
 * runtime already holds the complete entry list; use it to keep the sidebar's
 * family relation available for that whole run.
 */
export function readEvaluatorParentSessionId(entries: readonly SessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== EVALUATOR_SESSION_META_TYPE) continue;
    const parentSessionId = (entry.data as { parentSessionId?: unknown } | undefined)?.parentSessionId;
    if (typeof parentSessionId === "string" && parentSessionId.trim()) return parentSessionId.trim();
  }
  return null;
}

/**
 * Create an ordinary Pi branch fork and append a hidden family marker.
 *
 * Appending through SessionManager avoids rewriting the copied transcript: evaluator forks can
 * inherit very large worker histories, so the relation must be O(1) extra I/O after Pi has copied
 * the branch. The marker is initially the leaf (for startup role detection); the wrapper appends
 * it again after its verdict so a bounded tail read can recover it after the run. While it is
 * live, the runtime reads the same marker from its complete entry list.
 */
export function createEvaluatorSessionBranch(
  sourcePath: string,
  liveLeafId: string | undefined,
  workerSessionId: string,
  name: string,
): { sessionId: string; path: string; name: string | undefined } {
  let copy: ReturnType<typeof copySessionBranch>;
  try {
    copy = copySessionBranch(sourcePath, liveLeafId, () => name);
  } catch (error) {
    // A live run can expose a leaf before the SDK has appended it to disk. Evaluate the latest
    // durable branch instead of dropping the escalation; the source wrapper is never modified.
    if (liveLeafId === undefined || !(error instanceof SessionForkError) || error.code !== "unsaved") throw error;
    copy = copySessionBranch(sourcePath, undefined, () => name);
  }
  const manager = SessionManager.open(copy.path, dirname(copy.path));
  manager.appendCustomEntry(EVALUATOR_SESSION_META_TYPE, {
    version: 1,
    parentSessionId: workerSessionId,
    createdAt: new Date().toISOString(),
  });
  return { sessionId: copy.sessionId, path: copy.path, name: copy.name };
}

/**
 * The same copy as a side chat (ADR 0007, `lib/side-session.ts`): the metadata
 * entry goes directly after the header, where the list's bounded head read
 * finds it, with the first copied entry chained under it, and the hidden
 * boundary message goes last, as the new leaf. The selected branch's tool pin
 * and provider-visible tool manifest are carried into the side metadata. This
 * keeps capabilities aligned with the exact history point selected, rather than
 * inheriting a later pin from another branch. The copy is brand new and has no
 * wrapper yet, so this is the only rewrite it ever gets.
 */
export function createSideSession(
  sourcePath: string,
  liveLeafId?: string | null,
  name: string = SIDE_SESSION_NAME,
): { sessionId: string; path: string } {
  const copy = copySessionBranch(sourcePath, liveLeafId, () => name);
  const [header, first, ...rest] = readFileSync(copy.path, "utf8").trimEnd().split("\n");
  if (!header || !first) throw new Error("The copied side-chat session is empty");
  const firstEntry = JSON.parse(first) as { parentId?: string | null };
  // Parse the copied branch once. Its entries, not a session-wide latest pointer,
  // define the prompt and tool state at the selected fork point.
  const copiedEntries = [first, ...rest].filter(Boolean)
    .map((line) => JSON.parse(line) as SessionEntry);
  // Prefer the exact provider-facing prompt captured at a request whose branch
  // anchor is an ancestor of this selected leaf. Transcript reconstruction is only
  // a compatibility fallback for old sessions or requests without a persisted anchor.
  const capturedBranchPrompt = readEffectiveSystemPromptSnapshotForBranch(copy.sourceSessionId, copiedEntries);
  const selectedBranchPrompt = capturedBranchPrompt?.systemPrompt ?? extractSystemPromptFromEntries(copiedEntries);
  const parentPromptSnapshotId = capturedBranchPrompt?.snapshotId ?? (selectedBranchPrompt
    ? writeEffectiveSystemPromptSnapshot(copy.sourceSessionId, selectedBranchPrompt, undefined, { advanceLatest: false })
    : null);
  const metadata = createSideMetadataEntry(
    copy.sourceSessionId,
    `side-${randomUUID()}`,
    firstEntry.parentId ?? null,
    parentPromptSnapshotId,
    copy.parentToolNames,
  );
  firstEntry.parentId = metadata.id;
  const leaf = JSON.parse(rest.at(-1) ?? first) as { id: string };
  const pin = copy.toolSelection && createSessionToolSelectionEntry(copy.toolSelection, `side-tools-${randomUUID()}`, leaf.id);
  const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, pin?.id ?? leaf.id);
  const added = [...(pin ? [pin] : []), boundary].map((entry) => JSON.stringify(entry));
  writeFileSync(copy.path, [header, JSON.stringify(metadata), JSON.stringify(firstEntry), ...rest, ...added].join("\n") + "\n", { encoding: "utf8" });
  return { sessionId: copy.sessionId, path: copy.path };
}

function copySessionBranch(
  sourcePath: string,
  liveLeafId: string | null | undefined,
  nameFor: (source: SessionManager) => string | undefined,
): {
  sessionId: string;
  path: string;
  name: string | undefined;
  sourceSessionId: string;
  toolSelection: string[] | undefined;
  parentToolNames: string[] | undefined;
} {
  const live = liveLeafId !== undefined;
  // SessionManager.open() of a missing path silently starts an empty session.
  if (!existsSync(sourcePath)) {
    throw live
      ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
      : new SessionForkError("not_found", "Session not found");
  }
  // The copy is written **beside the source**, which is how the sidebar reads it:
  // a row of its own next to the session it came from. Since pi 1.8.0
  // `SessionManager.open(path)` without a `sessionDir` sends a new session to the
  // default directory of the opened session's cwd, so the source's own folder is
  // named here: pi's documented way to keep the copy where its source lives. A
  // session under a custom session directory (the chat root, a relocated
  // `sessions/` folder, a worktree whose cwd encodes elsewhere) would otherwise
  // fork into a folder the sidebar does not list it from.
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  const leafId = live ? liveLeafId : manager.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  // The wrapper's leaf is an entry not written yet.
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }

  const branch = manager.getBranch(leafId);
  // Tool-selection records are metadata attached to a branch leaf. The SDK does not
  // necessarily include a leaf's trailing custom entry in getBranch(leafId), even
  // though it is the current selection when the user forks without sending another
  // message. Include only records attached to this branch, never pins from sibling
  // branches.
  const allEntries = manager.getEntries();
  const leafIndex = allEntries.findIndex((entry) => entry.id === leafId);
  // The SDK may include a custom entry attached to the selected leaf even when
  // that entry was appended later to represent a tool pin for a subsequent turn.
  // Historical forks must not see metadata that occurs after their selected leaf.
  const branchWithHistoricalMetadata = branch.filter((entry) => {
    if (entry.type !== "custom" || entry.customType !== TOOL_SELECTION_TYPE) return true;
    const entryIndex = allEntries.findIndex((candidate) => candidate.id === entry.id);
    return entryIndex >= 0 && entryIndex <= leafIndex;
  });
  // A pin written after the current leaf is still active when the user forks the
  // current session without sending another message. It is not part of a historical
  // fork, even if its parentId happens to be that historical leaf.
  const isCurrentLeaf = leafId === manager.getLeafId();
  const trailingLeafToolSelections = isCurrentLeaf
    ? allEntries.filter((entry, index) =>
        index > leafIndex
        && entry.type === "custom"
        && entry.customType === TOOL_SELECTION_TYPE
        && entry.parentId === leafId,
      )
    : [];
  const branchWithLeafToolSelection = [...branchWithHistoricalMetadata, ...trailingLeafToolSelections] as SessionEntry[];
  // A copy carrying a subagent's metadata would be read as that subagent and
  // folded, out of sight, into its parent's family.
  if (readSubagentRun(branch as unknown as SessionEntry[], "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // The same read for a side chat: forking it would leak its parent's context
  // into a visible session (ADR 0007; promote is the intended path).
  if (readSideRelation(branch as unknown as SessionEntry[])) {
    throw new SessionForkError("side", "A side chat cannot be forked");
  }
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  // Read before createBranchedSession() repoints the instance to the copy.
  const name = nameFor(manager);
  const sourceSessionId = manager.getSessionId();
  const toolSelection = readSessionToolSelection(branchWithLeafToolSelection);
  // The latest provider-visible tool manifest is the source of truth for the parent's
  // active tools, including extension and MCP tools that cannot be represented by the
  // built-in preset pin alone.
  const parentToolNames = branchToolNames(branch as unknown as SessionEntry[]);
  const path = createBranchedSessionFromManager(manager, leafId);
  // Appended to the copy's file; a shell-only copy keeps it in memory until
  // it is written below.
  if (name) manager.appendSessionInfo(name);
  if (path && !existsSync(path)) {
    // pi writes the copy only once it has a user or assistant message; a
    // shell-only branch (pi-web keeps those sessions) is written here.
    const header = manager.getHeader();
    if (header) {
      const content = [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
    }
  }
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  return { sessionId: manager.getSessionId(), path, name, sourceSessionId, toolSelection, parentToolNames };
}

function branchToolNames(entries: readonly SessionEntry[]): string[] | undefined {
  const names = new Set<string>();
  let foundManifest = false;
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    const message = entry.message as typeof entry.message & {
      toolsAdded?: unknown;
      toolsRemoved?: unknown;
    };
    if (Array.isArray(message.toolsAdded)) {
      foundManifest = true;
      for (const tool of message.toolsAdded) {
        const name = typeof tool === "string"
          ? tool
          : typeof tool === "object" && tool !== null && typeof (tool as { name?: unknown }).name === "string"
            ? (tool as { name: string }).name
            : undefined;
        if (name) names.add(name);
      }
    }
    if (Array.isArray(message.toolsRemoved)) {
      for (const tool of message.toolsRemoved) {
        const name = typeof tool === "string"
          ? tool
          : typeof tool === "object" && tool !== null && typeof (tool as { name?: unknown }).name === "string"
            ? (tool as { name: string }).name
            : undefined;
        if (name) names.delete(name);
      }
    }
  }
  return foundManifest ? [...names] : undefined;
}
