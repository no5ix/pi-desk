import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_DIRECTORY = "pi-desk/effective-system-prompts";

interface EffectiveSystemPromptSnapshot {
  version: number;
  sessionId: string;
  snapshotId: string;
  cwd: string | null;
  systemPrompt: string;
  sha256: string;
  capturedAt: number;
}

interface EffectiveSystemPromptPointer {
  version: number;
  sessionId: string;
  snapshotId: string;
}

interface BranchSnapshotIndex {
  version: number;
  sessionId: string;
  snapshots: Record<string, string>;
}

function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

function snapshotId(sessionId: string, promptHash: string): string {
  return createHash("sha256").update(sessionId).update("\0").update(promptHash).digest("hex");
}

function pointerPath(sessionId: string, agentDir = getAgentDir()): string {
  return join(agentDir, SNAPSHOT_DIRECTORY, sessionKey(sessionId) + ".json");
}

function versionPath(id: string, agentDir = getAgentDir()): string {
  return join(agentDir, SNAPSHOT_DIRECTORY, "versions", id + ".json");
}

function branchIndexPath(sessionId: string, agentDir = getAgentDir()): string {
  return join(agentDir, SNAPSHOT_DIRECTORY, "branches", sessionKey(sessionId) + ".json");
}

function readBranchSnapshotIndex(sessionId: string): BranchSnapshotIndex {
  try {
    const index = JSON.parse(readFileSync(branchIndexPath(sessionId), "utf8")) as Partial<BranchSnapshotIndex>;
    if (index.version === SNAPSHOT_VERSION && index.sessionId === sessionId
      && typeof index.snapshots === "object" && index.snapshots !== null && !Array.isArray(index.snapshots)) {
      return { version: SNAPSHOT_VERSION, sessionId, snapshots: index.snapshots as Record<string, string> };
    }
  } catch {
    // A missing or malformed index is equivalent to no branch-specific captures.
  }
  return { version: SNAPSHOT_VERSION, sessionId, snapshots: {} };
}

/** Persist an immutable, content-addressed prompt version and advance the session's latest pointer. */
export function writeEffectiveSystemPromptSnapshot(
  sessionId: string,
  systemPrompt: string,
  cwd?: string,
  options: { advanceLatest?: boolean; branchAnchorId?: string } = {},
): string | null {
  if (!sessionId || typeof systemPrompt !== "string" || !systemPrompt.trim()) return null;
  try {
    const sha256 = createHash("sha256").update(systemPrompt).digest("hex");
    const id = snapshotId(sessionId, sha256);
    const snapshotAlreadyValid = readEffectiveSystemPromptSnapshotByReference(sessionId, id) === systemPrompt;
    if (snapshotAlreadyValid && options.advanceLatest !== false && !options.branchAnchorId
      && readEffectiveSystemPromptSnapshotReference(sessionId) === id) return id;
    const directory = join(getAgentDir(), SNAPSHOT_DIRECTORY);
    const versionsDirectory = join(directory, "versions");
    mkdirSync(versionsDirectory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    chmodSync(versionsDirectory, 0o700);
    const snapshot: EffectiveSystemPromptSnapshot = {
      version: SNAPSHOT_VERSION,
      sessionId,
      snapshotId: id,
      cwd: cwd ?? null,
      systemPrompt,
      sha256,
      capturedAt: Date.now(),
    };
    // Valid version files never change. Repair a missing or corrupted file before advancing
    // the pointer; side chats may hold this immutable reference for their entire lifetime.
    if (readEffectiveSystemPromptSnapshotByReference(sessionId, id) !== systemPrompt) {
      writePrivateFileAtomicSync(versionPath(id), JSON.stringify(snapshot) + "\n");
    }
    if (options.branchAnchorId) {
      const anchorId = options.branchAnchorId;
      if (typeof anchorId !== "string" || !anchorId.trim()) return id;
      const index = readBranchSnapshotIndex(sessionId);
      index.snapshots[anchorId] = id;
      const branchesDirectory = join(getAgentDir(), SNAPSHOT_DIRECTORY, "branches");
      mkdirSync(branchesDirectory, { recursive: true, mode: 0o700 });
      chmodSync(branchesDirectory, 0o700);
      writePrivateFileAtomicSync(branchIndexPath(sessionId), JSON.stringify(index) + "\n");
    }
    if (options.advanceLatest !== false) {
      const pointer: EffectiveSystemPromptPointer = { version: SNAPSHOT_VERSION, sessionId, snapshotId: id };
      writePrivateFileAtomicSync(pointerPath(sessionId), JSON.stringify(pointer) + "\n");
    }
    return id;
  } catch {
    // Prompt persistence must never prevent an otherwise healthy session from starting or running.
    return null;
  }
}

/** The current immutable snapshot reference for a session, or null for a legacy session. */
export function readEffectiveSystemPromptSnapshotReference(sessionId: string): string | null {
  if (!sessionId) return null;
  try {
    const pointer = JSON.parse(readFileSync(pointerPath(sessionId), "utf8")) as Partial<EffectiveSystemPromptPointer>;
    return pointer.version === SNAPSHOT_VERSION && pointer.sessionId === sessionId
      && typeof pointer.snapshotId === "string" && /^[a-f0-9]{64}$/.test(pointer.snapshotId)
      ? pointer.snapshotId
      : null;
  } catch {
    return null;
  }
}

/** Read one immutable snapshot by the reference stored in a side chat's metadata. */
export function readEffectiveSystemPromptSnapshotByReference(sessionId: string, id: string): string | null {
  if (!sessionId || !/^[a-f0-9]{64}$/.test(id)) return null;
  try {
    const parsed = JSON.parse(readFileSync(versionPath(id), "utf8")) as Partial<EffectiveSystemPromptSnapshot>;
    if (parsed.version !== SNAPSHOT_VERSION
      || parsed.sessionId !== sessionId
      || parsed.snapshotId !== id
      || typeof parsed.systemPrompt !== "string"
      || !parsed.systemPrompt.trim()
      || typeof parsed.sha256 !== "string"
      || createHash("sha256").update(parsed.systemPrompt).digest("hex") !== parsed.sha256
      || snapshotId(sessionId, parsed.sha256) !== id) {
      return null;
    }
    return parsed.systemPrompt;
  } catch {
    return null;
  }
}

/** Read the latest valid effective prompt for a session. */
export function readEffectiveSystemPromptSnapshot(sessionId: string): string | null {
  const id = readEffectiveSystemPromptSnapshotReference(sessionId);
  return id ? readEffectiveSystemPromptSnapshotByReference(sessionId, id) : null;
}


/** Resolve the newest captured provider prompt whose request anchor belongs to this branch. */
export function readEffectiveSystemPromptSnapshotForBranch(
  sessionId: string,
  entries: readonly unknown[],
): { snapshotId: string; systemPrompt: string } | null {
  if (!sessionId || !Array.isArray(entries)) return null;
  const index = readBranchSnapshotIndex(sessionId);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { id?: unknown } | null;
    if (!entry || typeof entry.id !== "string") continue;
    const id = index.snapshots[entry.id];
    if (typeof id !== "string") continue;
    const systemPrompt = readEffectiveSystemPromptSnapshotByReference(sessionId, id);
    if (systemPrompt) return { snapshotId: id, systemPrompt };
  }
  return null;
}

/** Recover the last system message from a persisted Pi branch without rebuilding project context. */
export function extractSystemPromptFromEntries(entries: readonly unknown[]): string | null {
  try {
    const messages = entries.flatMap((entry) => {
      const candidate = entry as { type?: unknown; message?: unknown } | null;
      return candidate?.type === "message" && typeof candidate.message === "object" && candidate.message !== null
        ? [candidate.message]
        : [];
    });
    const prompt = getCurrentSystemPrompt(messages as never);
    return typeof prompt === "string" && prompt.trim() ? prompt : null;
  } catch {
    // Historical transcripts can contain legacy or partially-written system entries.
    // Prompt recovery is best-effort: a malformed entry must not prevent a branch or
    // evaluator from opening with the SDK's normal prompt.
    return null;
  }
}
