// The runtime's bounded live-session read.
//
// `session.manager` answers a session's *whole* entries array and tree in one response, and that
// shape is load-bearing for two real consumers (the fork route and the file-diff route, which
// diff every entry the session ever appended). For a 50 MB transcript it is also a 50 MB IPC
// response on every page read - deep-copied by `wireSafe`, stringified by the transport, parsed
// by the web process, three times per page load (detail, context, stats all asked for it). Real
// sessions here reach 47 MB, and past the 64 MB transport cap the session stops opening at all:
// the transport answers `payload_too_large`, and a live session's disk file is *not* a valid
// fallback (it is missing the tail the manager holds).
//
// So the reads that only need a *projection* ask for the projection: the host runs the same pure
// functions the routes used to run in-process - over the entries, in the process that owns them -
// and sends back only what the response shows: the tail-windowed chat context, cumulative stats,
// the projected tree (branch points and roots; linear runs compressed to ids), notices, subagent
// and tool-selection facts. One call per page read, bounded by the window the browser already
// asked for, with no full-entries transfer on the hot path.
//
// The disk paths are untouched: the runtime holds the session, this answers; it does not, the
// route reads the file, exactly as before.

import { buildSessionContext, buildSessionContextAfter, getSessionSettings } from "./session-reader.ts";
import { readSessionContextUsage } from "./session-context-usage.ts";
import { computeSessionStats } from "./session-stats.ts";
import { computeSessionTotalActiveMs } from "./session-timing.ts";
import { readSubagentRun, readSubagentSessionResources } from "./subagents.ts";
import { readSessionToolSelection } from "./session-tool-selection.ts";
import { projectTreeForResponse, toSummaryTree } from "./project-tree.ts";
import { flattenSessionTree, type SessionTreeWireNode } from "./session-tree-wire.ts";
import { attachTranscriptNotices, readSessionTranscriptNotices, type NoticeModelLookup } from "./transcript-notices-server.ts";
import { sideOwnEntries } from "./side-session.ts";
import { taskPlanFromSessionEntries } from "./task-tracker/plan.ts";
import { resolveSessionPageToolResultBytes } from "./event-payload-limit.ts";
import type { ContextUsage } from "./pi-types.ts";
import type { SessionEntry } from "./types.ts";

export type SessionViewMode = "detail" | "context" | "stats";

export interface SessionViewParams {
  mode: SessionViewMode;
  /** The chat window size, in entries (the route's `?tail=`). */
  tail?: number;
  wholeTurns?: boolean;
  deferThinking?: boolean;
  deferMedia?: boolean;
  /** Summary tree: ids and previews only, no entry payloads (the sidebar's tree). */
  summaryTree?: boolean;
  /** Context mode: the branch position to project. */
  leafId?: string | null;
  /** Context mode: page upward - fetch the ancestors of this entry, excluding it. */
  before?: string | null;
  /** Context mode: page forward from this retained active-branch entry. */
  after?: string | null;
}

/** The structural view of a live `SessionManager` this projection reads. */
export interface SessionViewManager {
  getEntries(): unknown[];
  getBranch(): unknown[];
  getLeafId(): string | null;
  getTree(): unknown;
  getHeader(): Record<string, unknown> | null;
  getSessionName(): string | null;
}

const statsCache = new Map<string, { key: string; summary: NonNullable<SessionViewPayload["summary"]> }>();

/** Test seam: the stats memo is process state, and suites need it empty. */
export function clearSessionViewStatsCacheForTests(): void {
  statsCache.clear();
}

/**
 * The notices' price lookup, built where the model registry is.
 *
 * In-process this was pi's live model runtime. Across the socket it is the answer for this
 * session's current model, taken with the snapshot: the notices need one price, and a lookup
 * that crossed a socket per usage entry would turn every session read into a round trip.
 */
export function noticeModelLookupFor(modelRuntime: Record<string, unknown> | undefined): NoticeModelLookup | undefined {
  const model = modelRuntime?.model as { provider?: string; id?: string; cost?: { cacheRead?: number } } | undefined;
  if (!model?.provider || !model.id) return undefined;
  const provider = model.provider;
  const id = model.id;
  const cost = model.cost;
  return { getModel: (wantProvider: string, wantId: string) => (wantProvider === provider && wantId === id ? { cost } : undefined) };
}

export interface SessionViewPayload {
  mode: SessionViewMode;
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  leafId: string | null;
  entryCount: number;
  latestEntryId: string | null;

  // detail
  context?: unknown;
  /** The projected tree, flat on the wire: the client rebuilds the nested nodes the route reads. */
  tree?: ReturnType<typeof flattenSessionTree>;
  /** The entries of the projected tree nodes only - what the client rebuilds the nodes from. */
  treeEntries?: unknown[];
  summaryTree?: boolean;
  stats?: unknown;
  totalActiveMs?: number;
  /**
   * The context-window reading of the live session's branch (percent, tokens, window), built by
   * `readSessionContextUsage` over the manager's entries and the window resolved from models.json /
   * pi's catalog - the same reading the disk path answers for a session the runtime does not hold.
   * Without it the header's context chip lost its percentage on every runtime-held conversation:
   * the live `get_state` reading exists only while the wrapper answers on a model with a known
   * window, and a conversation opened from the sidebar (wrapper built to read, no model run yet)
   * showed its cumulative totals, not its context, while a completed session read from disk showed
   * the full sentence. Three reads of one conversation, three different chips.
   */
  contextUsage?: ContextUsage | null;
  firstUserMessage?: unknown;
  subagent?: unknown;
  tools?: string[];
  header?: Record<string, unknown> | null;
  sessionName?: string | null;
  /**
   * The durable Task Progress plan: the newest `pi-desk-task-plan` entry (or the `update_plan` /
   * `advance_task` tool result a pre-entry session carries), read over the entries in this process.
   * The card above the composer used to learn the plan only from the task-tracker extension's live
   * widget, and that widget exists only once the runtime has built the session's wrapper and the
   * extension has activated — 5 to 10 seconds on a cold open. The card printed `0/0` for all of it.
   * The plan is a durable session entry, so the session read answers it beside the tree and the
   * stats, and the card paints the plan on its first frame.
   */
  taskPlan?: unknown;

  // context
  noticesContext?: unknown;
  tail?: number;
  before?: string | null;

  // stats
  summary?: {
    tokens: unknown;
    cost: number;
    toolCalls: number;
    totalActiveMs: number;
    model?: unknown;
    thinkingLevel?: string;
  };
}

/**
 * Project one live session for one route, over the manager's entries, in the runtime.
 *
 * `modelRuntime` is the wrapper's, already narrowed to plain fields by the caller
 * (`wireSafeModelRuntime`); the notices use it as a one-model price lookup.
 */
export function buildSessionViewPayload(
  manager: SessionViewManager,
  modelRuntime: Record<string, unknown> | undefined,
  params: SessionViewParams,
  identity: { sessionId: string; sessionFile: string | null; cwd: string },
): SessionViewPayload {
  const entries = manager.getEntries() as SessionEntry[];
  const leafId = manager.getLeafId();
  const latestEntry = entries[entries.length - 1] as { id?: string } | undefined;
  const payload: SessionViewPayload = {
    mode: params.mode,
    sessionId: identity.sessionId,
    sessionFile: identity.sessionFile,
    cwd: identity.cwd,
    leafId,
    entryCount: entries.length,
    latestEntryId: typeof latestEntry?.id === "string" ? latestEntry.id : null,
  };
  const models = noticeModelLookupFor(modelRuntime);

  if (params.mode === "stats") {
    // The stats route's exact computation, host-side: cumulative usage over the session's own
    // entries (side-chat imports excluded), active time, recorded settings. The switcher polls
    // this while agents run, so the summary is memoised per session and reused while its
    // entries, leaf and last entry are unchanged - the web side used to cache the whole live
    // view per poll, which is the transfer this call exists to remove.
    const cacheKey = `${entries.length}:${payload.latestEntryId ?? ""}:${leafId ?? ""}`;
    const cached = statsCache.get(identity.sessionId);
    if (cached && cached.key === cacheKey) {
      payload.summary = cached.summary;
      return payload;
    }
    const own = sideOwnEntries(entries) as SessionEntry[];
    const stats = computeSessionStats(own);
    payload.summary = {
      tokens: stats.tokens,
      cost: stats.cost,
      toolCalls: stats.toolCalls,
      totalActiveMs: computeSessionTotalActiveMs(own as never),
      ...getSessionSettings(entries, leafId),
    };
    if (statsCache.size > 200) statsCache.clear();
    statsCache.set(identity.sessionId, { key: cacheKey, summary: payload.summary });
    return payload;
  }

  if (params.mode === "context") {
    // Context reads may explicitly project a non-active leaf while the runtime manager keeps
    // its own active pointer. The page identity must name the branch actually read, not that
    // manager pointer, or the client correctly rejects every explicit branch-switch response.
    const contextLeafId = params.leafId ?? leafId;
    payload.leafId = contextLeafId;
    const notices = readSessionTranscriptNotices({
      entries,
      cwd: String(manager.getHeader()?.cwd ?? identity.cwd),
      leafId: contextLeafId,
      models,
    });
    // A request that names no leaf asks for the session's **current** leaf, exactly as the
    // notices call above reads it. `buildSessionContext` answers an explicitly null leaf with
    // an empty context (a leaf switch to nothing), and the wire's `leafId: null` is "absent":
    // measured on a live 1,200-entry session, this call answered 0 messages with
    // `oldestEntryId: null, hasMore: false`, and the chat's page erased its loaded window
    // and its paging cursor with that empty answer.
    payload.noticesContext = attachTranscriptNotices(params.after
      ? buildSessionContextAfter(entries as never, contextLeafId, params.after, {
        deferThinking: params.deferThinking,
        deferToolResultImages: params.deferMedia,
        tail: params.tail,
        wholeTurns: params.wholeTurns,
        sessionId: identity.sessionId,
        payloadLimitBytes: resolveSessionPageToolResultBytes(process.env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES),
      })
      : buildSessionContext(entries as never, params.before ?? params.leafId ?? leafId, {
        deferThinking: params.deferThinking,
        deferToolResultImages: params.deferMedia,
        tail: params.tail,
        excludeLeaf: Boolean(params.before),
        branchLeafId: contextLeafId,
        wholeTurns: params.wholeTurns,
        sessionId: identity.sessionId,
        payloadLimitBytes: resolveSessionPageToolResultBytes(process.env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES),
      }), notices);
    payload.tail = params.tail;
    payload.before = params.before ?? null;
    return payload;
  }

  // detail
  const rawTree = manager.getTree() as SessionTreeWireNode[];
  const projected = params.summaryTree
    ? toSummaryTree(projectTreeForResponse(rawTree as never) as never)
    : projectTreeForResponse(rawTree as never);
  const flat = flattenSessionTree(projected as unknown as SessionTreeWireNode[]);
  // The client rebuilds projected nodes by pairing flat ids with entry objects; a projected
  // tree is branch points and roots, so this entry list is a fraction of the session.
  const treeEntries: unknown[] = [];
  const seen = new Set<string>();
  const collect = (nodes: readonly unknown[]): void => {
    for (const node of nodes) {
      const entry = (node as { entry?: { id?: string } }).entry;
      const id = entry?.id;
      if (typeof id === "string" && !seen.has(id)) {
        seen.add(id);
        treeEntries.push(entry);
      }
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) collect(children);
    }
  };
  collect(projected as unknown as readonly unknown[]);
  payload.tree = flat;
  payload.treeEntries = treeEntries;
  payload.summaryTree = params.summaryTree === true;

  payload.context = buildSessionContext(entries as never, leafId, {
    deferThinking: params.deferThinking,
    deferToolResultImages: params.deferMedia,
    tail: params.tail,
    wholeTurns: params.wholeTurns,
    sessionId: identity.sessionId,
    payloadLimitBytes: resolveSessionPageToolResultBytes(process.env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES),
  });
  payload.stats = computeSessionStats(entries);
  payload.totalActiveMs = computeSessionTotalActiveMs(entries as never);
  // The context reading, over the branch the projection shows. The helper never throws; a model
  // with no recorded window answers null and the chip falls back to the totals, as it always has.
  payload.contextUsage = readSessionContextUsage(manager.getBranch() as SessionEntry[], leafId);
  const firstUserEntry = entries.find((entry) => entry.type === "message" && (entry as { message?: { role?: string } }).message?.role === "user");
  payload.firstUserMessage = firstUserEntry && firstUserEntry.type === "message" ? firstUserEntry.message : undefined;
  const header = manager.getHeader();
  payload.header = header;
  payload.sessionName = manager.getSessionName();
  payload.subagent = header
    ? readSubagentRun(entries as never, String((header as { id?: unknown }).id ?? ""), identity.sessionFile ?? "")
    : null;
  payload.tools = readSubagentSessionResources(entries as never)?.tools ?? readSessionToolSelection(entries as never);
  // Walked backwards over entries this projection already holds in memory: the newest plan is at the
  // tail, so the scan stops on the first hit. No extra read, no extra transfer beyond the plan JSON.
  payload.taskPlan = taskPlanFromSessionEntries(entries as never);
  return payload;
}
