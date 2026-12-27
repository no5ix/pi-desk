// Bounded in-memory snapshot of one session's rendered view, so switching back
// to a recently visited session shows history immediately while a background
// freshness check runs.
//
// Constraints (deliberate):
// - Page-memory only. Never localStorage/IndexedDB/Service Worker, never sent
//   anywhere. Cleared by a full page reload by design.
// - LRU: at most MAX_SESSIONS sessions and MAX_TOTAL_BYTES serialized bytes;
//   oversize or error snapshots are simply not cached.
// - Only *settled history* is cached: the confirmed message window, entry ids,
//   active leaf, pagination cursor, summary tree, and display stats. Never
//   streaming state, queued messages, run state, or SSE objects.

import type { AgentMessage } from "./types";
import { estimateEntryBytes } from "./byte-estimate";

export interface SessionViewSnapshot {
	sessionId: string;
	/** Opaque server revision the snapshot was validated against. */
	revision: string;
	messages: AgentMessage[];
	entryIds: string[];
	leafId: string | null;
	/** Oldest entry id currently loaded — the pagination cursor. */
	oldestEntryId: string | null;
	hasMore: boolean;
	/** Forward fetch cursor; may be a hidden raw entry beyond the last visible row. */
	newestEntryId?: string | null;
	/** First visible row retained in the cached window, separate from its raw fetch cursor. */
	firstRetainedEntryId?: string | null;
	/** Last visible row retained in the cached window, separate from its raw forward cursor. */
	lastRetainedEntryId?: string | null;
	/** Active leaf ID that the cached cursors belong to. */
	branchToken?: string;
	/** Whether the active branch has rows newer than this retained window. */
	hasLater?: boolean;
	/** Last visible row before the unloaded forward gap; distinct from a raw hidden-entry cursor. */
	newerBoundaryEntryId?: string | null;
	/** Turns before `oldestEntryId` (the server's `turnsBefore`). */
	turnsBefore?: number;
	/** Summary-format branch tree (no bodies) when the server sent one. */
	summaryTree?: unknown;
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
	stats?: unknown;
	totalActiveMs?: number;
	/** The durable Task Progress plan the last read recovered, so switching back to a visited
	 *  conversation paints its plan on the first frame, not after the background freshness read. */
	taskPlan?: unknown;
	/** Ids of history pages the user already paged in beyond the first window. */
	loadedEntryIds: string[];
	savedAt: number;
}

const MAX_SESSIONS = 8;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const TTL_MS = 10 * 60_000;

declare global {
	var __piSessionViewCache: Map<string, SessionViewSnapshot> | undefined;
}

function cache(): Map<string, SessionViewSnapshot> {
	if (!globalThis.__piSessionViewCache) globalThis.__piSessionViewCache = new Map();
	return globalThis.__piSessionViewCache;
}

// A snapshot's size, measured once when it is stored: its messages are never
// mutated in place. Summing stored sizes replaced a JSON.stringify of every
// cached session (up to 32 MB) on each store, which ran at every run's end,
// compaction and session switch.
const snapshotSizes = new WeakMap<SessionViewSnapshot, number>();

function snapshotBytes(snapshot: SessionViewSnapshot): number {
	const known = snapshotSizes.get(snapshot);
	if (known !== undefined) return known;
	// The shared estimator is UTF-8/V8 aware and bounded by a node budget. JSON.stringify
	// allocates a second copy and counts UTF-16 code units as bytes, under-accounting CJK/emoji.
	const bytes = estimateEntryBytes(snapshot);
	snapshotSizes.set(snapshot, bytes);
	return bytes;
}

function evictToFit(): void {
	const store = cache();
	while (store.size > MAX_SESSIONS) {
		const oldestKey = store.keys().next().value;
		if (oldestKey === undefined) break;
		store.delete(oldestKey);
	}
	let total = 0;
	for (const snapshot of store.values()) total += snapshotBytes(snapshot);
	while (total > MAX_TOTAL_BYTES && store.size > 0) {
		const oldestKey = store.keys().next().value;
		if (oldestKey === undefined) break;
		const removed = store.get(oldestKey);
		store.delete(oldestKey);
		if (removed) total -= snapshotBytes(removed);
	}
}

export function getSessionViewSnapshot(sessionId: string): SessionViewSnapshot | null {
	const snapshot = cache().get(sessionId);
	if (!snapshot) return null;
	if (Date.now() - snapshot.savedAt > TTL_MS) {
		cache().delete(sessionId);
		return null;
	}
	// LRU touch.
	cache().delete(sessionId);
	cache().set(sessionId, snapshot);
	return snapshot;
}

/** Store a snapshot; returns false when it was refused (oversize/invalid). */
export function setSessionViewSnapshot(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean {
	// The message/id arrays are one address space. A partial or mismatched pair can restore rows
	// whose actions point at the wrong session entries, and a hasMore flag without a cursor
	// restores an older-history affordance that cannot issue a request.
	if (snapshot.messages.length !== snapshot.entryIds.length) return false;
	if (snapshot.hasMore && !snapshot.oldestEntryId) return false;
	const firstAddressedId = snapshot.entryIds.find((id) => typeof id === "string" && id.length > 0) ?? null;
	const lastAddressedId = [...snapshot.entryIds].reverse().find((id) => typeof id === "string" && id.length > 0) ?? null;
	// Fetch cursors can name hidden raw transcript entries that do not render as messages.
	// Keep the retained visible boundaries alongside them so the cache can still validate
	// message/id alignment without incorrectly rejecting a valid cursor-only span.
	if (snapshot.firstRetainedEntryId !== undefined) {
		if (snapshot.firstRetainedEntryId !== firstAddressedId) return false;
	} else if (snapshot.oldestEntryId !== firstAddressedId) return false;
	if (snapshot.lastRetainedEntryId !== undefined) {
		if (snapshot.lastRetainedEntryId !== lastAddressedId) return false;
	} else if (snapshot.newestEntryId !== undefined && snapshot.newestEntryId !== lastAddressedId) return false;
	if (snapshot.hasLater && !snapshot.newestEntryId) return false;
	if (snapshot.newerBoundaryEntryId != null && !snapshot.entryIds.includes(snapshot.newerBoundaryEntryId)) return false;
	if (snapshot.branchToken !== undefined && snapshot.branchToken !== (snapshot.leafId ?? "empty")) return false;
	// A window with no rows is not a snapshot, it is the blank conversation area the fast path would
	// paint on the next visit — and `revisionUnchanged` refuses to repair it, so the blank is sticky
	// across visits. Refuse it and let the next read answer for real.
	if (!snapshot.sessionId || !snapshot.revision || snapshot.messages.length === 0) return false;
	const store = cache();
	const entry: SessionViewSnapshot = { ...snapshot, savedAt: Date.now() };
	const bytes = snapshotBytes(entry);
	// Refuse an oversized replacement before evicting the last known-good snapshot.
	// A transient large window must not turn a useful cached conversation into a cache miss.
	if (bytes > MAX_TOTAL_BYTES) return false;
	store.delete(snapshot.sessionId);
	store.set(entry.sessionId, entry);
	evictToFit();
	return cache().has(entry.sessionId);
}

export function deleteSessionViewSnapshot(sessionId: string): void {
	cache().delete(sessionId);
}

export function clearSessionViewCache(): void {
	cache().clear();
}

/** True when a cached window still covers every entry the UI has loaded. */
export function snapshotCoversLoadedEntries(
	snapshot: SessionViewSnapshot,
	loadedEntryIds: string[],
): boolean {
	if (loadedEntryIds.length === 0) return true;
	const known = new Set([...snapshot.entryIds, ...snapshot.loadedEntryIds]);
	return loadedEntryIds.every((id) => known.has(id));
}

/** Test seam: drop all module state. */
export function resetSessionViewCacheForTests(): void {
	globalThis.__piSessionViewCache = undefined;
}
