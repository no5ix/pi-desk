import { NextResponse } from "next/server";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import {
  attachSessionProjectInfo,
  listAllSessions,
  mergeSessionLists,
  openSessionManager,
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  buildSessionContext,
  readSessionHeader,
} from "@/lib/session-reader";
import { sessionPathKey } from "@/lib/session-path";
import { abortSubagent, evictSessionWrapperIfDiskAhead, getLiveRpcSession, requestRuntimeSessionView, getRpcSession, getRpcSessionInfos, renameRpcSession, shutdownRuntimeSession } from "@/lib/runtime-client";
import { runtimeFailureResponse } from "@/lib/runtime-http";
import { projectTreeForResponse, toSummaryTree } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { computeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { readSessionContextUsage } from "@/lib/session-context-usage";
import type { ContextUsage } from "@/lib/pi-types";
import { startServerPerf } from "@/lib/perf";
import { computeSessionRevision } from "@/lib/session-revision";
import type { SessionEntry } from "@/lib/types";
import { readSubagentRun, readSubagentSessionResources, SUBAGENT_META_TYPE } from "@/lib/subagents";
import { readSessionToolSelection } from "@/lib/session-tool-selection";
import { jsonResponse } from "@/lib/json-response";
import { isChatFolderPath } from "@/lib/chat-workspace";
import { taskPlanFromSessionEntries, type TaskPlan } from "@/lib/task-tracker/plan";
import { samePath } from "@/lib/paths";
import { moveFolderToTrash } from "@/lib/trash";
import { replaceFileAtomicSync } from "@/lib/atomic-file";
import { forgetSessionUiState } from "@/lib/session-ui-state";
import { errorMessage } from "@/lib/errors";
import { resolveSessionPageToolResultBytes } from "@/lib/event-payload-limit";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const perf = startServerPerf("GET /api/sessions/[id]");
  try {
    perf?.span("resolve");
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";

    // A live wrapper only reflects the appends pi-web itself made. When another
    // pi process (the TUI) writes the same session file, the in-memory index
    // stays stale. Only probe on ?force=1 (session mount / page refresh): two
    // processes writing one JSONL is unsupported, so post-turn reads must not
    // scan disk. Eviction is idle-only; mid-run the wrapper owns the write path.
    let liveWrapper = getLiveRpcSession(id);
    let wrapperRebuilt = false;
    if (force && liveWrapper && await evictSessionWrapperIfDiskAhead(id)) {
      wrapperRebuilt = true;
      liveWrapper = undefined;
    }
    const liveRpc = liveWrapper;
    const resolvedPath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // The runtime's live manager when it holds the session (it knows what the session appended
    // since its last flush); the file when it does not. A live read that comes back empty means
    // the session went away under us - saying so is better than reading a file that is missing
    // its tail. A live read is now a *projection* (`session.view`): the tail-windowed context,
    // cumulative stats and the projected tree are computed over the entries inside the runtime,
    // and the response carries only what this route shows. The whole-entries transfer (`
    // session.manager`) stays for the routes that read every entry - fork and file-diff.
    const summaryTree = searchParams.get("tree") === "summary";
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const rawTail = Number(searchParams.get("tail"));
    const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
    // Chat-view loads ask for whole turns; the default keeps `tail` an exact cap.
    const wholeTurns = searchParams.has("wholeTurns");

    let filePath = "";
    let leafId: string | null = null;
    let tree: unknown = [];
    let context: unknown;
    let stats: SessionFileStats;
    // The context reading of a conversation the runtime does not hold. A live one answers
    // through `get_state`, which is authoritative; a completed session answers here, from its
    // file, so the header's context chip has a real percentage on it too.
    let contextUsage: ContextUsage | null = null;
    let totalActiveMs = 0;
    let entryCount = 0;
    let latestEntryId: string | null = null;
    let sessionName: string | null = null;
    let firstUserMessage: unknown;
    let header: { id: string; cwd?: string; timestamp: string; parentSession?: string } | null = null;
    type SessionHeaderLite = { id: string; cwd?: string; timestamp: string; parentSession?: string };
    let subagent: ReturnType<typeof readSubagentRun> = null;
    let toolNames: string[] | undefined;
    // The plan the Task Progress card shows. It is a durable session entry, so the session read can
    // answer it; making the card wait for the extension's live widget is the `0/0` that sat on
    // screen for the 5 to 10 seconds a cold session open takes.
    let taskPlan: TaskPlan | null = null;

    if (liveRpc) {
      const view = await requestRuntimeSessionView(id, {
        mode: "detail",
        tail,
        wholeTurns,
        deferThinking,
        deferMedia: deferToolResultImages,
        summaryTree,
      });
      if (!view) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      perf?.span("view");
      filePath = liveRpc.sessionFile || view.sessionFile || "";
      leafId = view.leafId;
      tree = view.tree ?? [];
      context = view.context;
      stats = view.stats as SessionFileStats;
      totalActiveMs = view.totalActiveMs ?? 0;
      entryCount = view.entryCount;
      latestEntryId = view.latestEntryId;
      sessionName = view.sessionName ?? null;
      firstUserMessage = view.firstUserMessage;
      header = (view.header as SessionHeaderLite | null) ?? null;
      subagent = view.subagent as typeof subagent;
      toolNames = view.tools;
      taskPlan = (view.taskPlan as TaskPlan | null | undefined) ?? null;
      // The runtime computes the context reading over the branch it holds (the manager owns the
      // tail the disk file has not flushed). A live wrapper with no model run yet answers it from
      // the file's entries, exactly as a completed session does; `get_state` overrides it the
      // moment the run starts. Without this the chip lost its percentage on every runtime-held
      // conversation - the runtime view carried stats and the plan, and no context reading.
      contextUsage = view.contextUsage ?? null;
    } else {
      const sm = openSessionManager(resolvedPath!);
      perf?.span("open");
      filePath = sm.getSessionFile() || resolvedPath || "";
      const entries = sm.getEntries() as SessionEntry[];
      leafId = sm.getLeafId();
      tree = summaryTree
        ? toSummaryTree(projectTreeForResponse(sm.getTree() as Parameters<typeof projectTreeForResponse>[0]))
        : projectTreeForResponse(sm.getTree() as Parameters<typeof projectTreeForResponse>[0]);
      perf?.span("tree");
      context = buildSessionContext(entries as never, leafId, {
        deferThinking,
        deferToolResultImages,
        tail,
        wholeTurns,
        sessionId: id, // local: lazy URLs for historical tool-result images
        payloadLimitBytes: resolveSessionPageToolResultBytes(process.env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES),
      });
      perf?.span("context");
      totalActiveMs = computeSessionTotalActiveMs(entries);
      // Cumulative usage over ALL entries, including history compacted away - the same
      // aggregation the SDK's getSessionStats() uses. Lets the client keep monotonic token/cost
      // counters across compaction and page reloads.
      stats = computeSessionStats(entries as unknown as SessionEntry[]);
      perf?.span("stats");
      // The window is the one number the file does not carry (pi resolves it from its model
      // registry, which the live session owns), so it is resolved from pi's built-in catalog
      // and the user's models.json inside the helper, which never throws.
      contextUsage = readSessionContextUsage(sm.getBranch() as SessionEntry[], leafId);
      perf?.span("context usage");
      entryCount = entries.length;
      const latestEntry = entries[entries.length - 1] as { id?: string } | undefined;
      latestEntryId = typeof latestEntry?.id === "string" ? latestEntry?.id : null;
      sessionName = sm.getSessionName() ?? null;
      const firstUserEntry = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
      firstUserMessage = firstUserEntry?.type === "message" ? firstUserEntry.message : undefined;
      header = sm.getHeader() as SessionHeaderLite | null;
      subagent = header ? readSubagentRun(entries as never, header.id, filePath) : null;
      toolNames = readSubagentSessionResources(entries as never)?.tools
        ?? readSessionToolSelection(entries as never);
      taskPlan = taskPlanFromSessionEntries(entries as never);
    }
    perf?.span("tree");

    // Opaque freshness token for the session view cache. Derived from the
    // disk fingerprint and the actual read source; null tells the client the
    // snapshot is unstable and must not be cached as fresh.
    const snapshotRevision = computeSessionRevision({
      filePath,
      sourceId: liveRpc ? `runtime:${String(liveRpc.sessionId)}` : "disk",
      entryCount,
      latestEntryId,
      leafId: leafId ?? null,
    });

    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    // `subagent`, `toolNames`, `sessionName`, `firstUserMessage` and `header` were computed above,
    // in the branch that read the entries: the live branch took them from the runtime's
    // projection, the disk branch computed them here. The info block below reads one set.
    const info = header ? (await attachSessionProjectInfo([{
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sessionName ?? undefined,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      firstMessage: firstUserMessage
        ? (() => {
            const c = (firstUserMessage as { content: unknown }).content;
            return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
          })()
        : "(no messages)",
      parentSessionId,
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: liveRpc?.isRunning() ? "running" as const : subagent.status } }
        : header.parentSession
          ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
          : {}),
      transient: !filePath || !existsSync(filePath),
    }]))[0] : null;

    return perf?.attach(jsonResponse(
      req,
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(taskPlan ? { taskPlan } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    )) ?? jsonResponse(
      req,
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(taskPlan ? { taskPlan } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    );
  } catch (error) {
    // A live session's content is the runtime's to give. When it is not answering, that is the news -
    // with a status that says the server side is not ready - and the chat area prints the sentence
    // beside its Retry, instead of the bare `Error: HTTP 500` an outage used to leave there.
    return runtimeFailureResponse(error, "the runtime did not answer the session read")
      ?? NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // A live session owns its file: a second manager appending behind its back
    // leaves the live one (and GET, which reads it) on the old name, and hangs
    // the entry off a leaf the live tree has moved past. Before the first flush
    // the file is also a stub the runtime is about to write over. So whenever
    // the session is live, let its own manager record the name. Unlike the
    // set_session_name command this accepts "", which clears the title.
    const live = getRpcSession(id);
    if (live?.isAlive()) {
      // The live session owns its name; the runtime is the process that holds it.
      await renameRpcSession(id, name.trim());
      invalidateSessionListCache();
      return NextResponse.json({ ok: true });
    }
    if (!existsSync(filePath)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // PATCH writes via appendSessionInfo — open fresh, bypassing the cache.
    const sm = openSessionManager(filePath, { mutable: true });
    sm.appendSessionInfo(name.trim());
    invalidateSessionManagerCache(filePath);
    invalidateSessionListCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return runtimeFailureResponse(error, "the runtime did not answer the rename")
      ?? NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/sessions/[id]
// ?chatFolder=trash also moves a chat's own folder to the Trash, unless another session
// (a fork shares its parent's folder) still lives there.
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const trashChatFolder = new URL(req.url).searchParams.get("chatFolder") === "trash";
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Read only the bounded header before deleting.
    let parentSessionPath: string | undefined;
    let sessionCwd: string | undefined;
    try {
      const header = readSessionHeader(filePath);
      parentSessionPath = header?.parentSession;
      sessionCwd = header?.cwd;
    } catch (error) {
      // Empty runtime sessions have a cached path before their first disk write.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let parentSessionId: string | undefined;
    if (parentSessionPath) {
      try {
        // The parent may have been deleted or moved already; treat it as absent.
        parentSessionId = readSessionHeader(parentSessionPath)?.id;
      } catch {
        parentSessionId = undefined;
      }
    }

    const targetPathKey = sessionPathKey(filePath);
    const dir = dirname(filePath);
    // Deleting a session also deletes every persisted or live subagent below it.
    // The runtime's live sessions are part of the cascade's census, but a
    // runtime that is not answering is not a reason to keep the file: the disk
    // scan below still finds every persisted child, and the list route answers
    // the same outage with the disk list alone.
    const sessions = mergeSessionLists(
      await listAllSessions({ force: true }),
      await getRpcSessionInfos({ includeTransient: true }).catch(() => []),
    );
    const childrenByParent = new Map<string, string[]>();
    for (const session of sessions) {
      if (session.relation?.kind !== "subagent") continue;
      const children = childrenByParent.get(session.relation.parentSessionId) ?? [];
      children.push(session.id);
      childrenByParent.set(session.relation.parentSessionId, children);
    }
    const sessionPaths = new Map(sessions.map((session) => [session.id, session.path]));
    // Include local files even when the global catalogue is stale or incomplete.
    try {
      for (const file of readdirSync(dir).filter((name) => name.endsWith(".jsonl"))) {
        const childPath = join(dir, file);
        if (sessionPathKey(childPath) === targetPathKey) continue;
        try {
          const lines = readFileSync(childPath, "utf8").split("\n");
          const header = JSON.parse(lines[0]) as { type?: string; id?: string };
          if (header.type !== "session" || typeof header.id !== "string") continue;
          const entries = lines.slice(1).flatMap((line) => {
            try { return [JSON.parse(line) as SessionEntry]; } catch { return []; }
          });
          const subagent = readSubagentRun(entries, header.id, childPath);
          if (!subagent) continue;
          const children = childrenByParent.get(subagent.parentSessionId) ?? [];
          children.push(header.id);
          childrenByParent.set(subagent.parentSessionId, children);
          sessionPaths.set(header.id, childPath);
        } catch { /* skip malformed or concurrently removed sessions */ }
      }
    } catch { /* skip if dir unreadable */ }
    const deletedSessionIds = new Set<string>([id]);
    const pending = [id];
    while (pending.length > 0) {
      const parentId = pending.pop()!;
      for (const childId of childrenByParent.get(parentId) ?? []) {
        if (deletedSessionIds.has(childId)) continue;
        deletedSessionIds.add(childId);
        pending.push(childId);
      }
    }
    const deletedPaths = new Map<string, string>([[id, filePath]]);
    for (const deletedId of deletedSessionIds) {
      const sessionPath = sessionPaths.get(deletedId);
      if (sessionPath) deletedPaths.set(deletedId, sessionPath);
    }
    for (const deletedId of deletedSessionIds) {
      if (deletedPaths.has(deletedId)) continue;
      const runtimePath = getRpcSession(deletedId)?.sessionFile;
      if (runtimePath) deletedPaths.set(deletedId, runtimePath);
      else {
        const resolvedPath = await resolveSessionPath(deletedId);
        if (resolvedPath) deletedPaths.set(deletedId, resolvedPath);
      }
    }
    const deletedPathKeys = new Set([...deletedPaths.values()].map((path) => sessionPathKey(path)));

    // Re-attach all direct children to this session's parent (cascade re-parent)
    // Scan sibling files in the same directory
    try {
      const files = readdirSync(dir).filter(
        (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
      );
      for (const file of files) {
        const childPath = join(dir, file);
        if (deletedPathKeys.has(sessionPathKey(childPath))) continue;
        try {
          const content = readFileSync(childPath, "utf8");
          const lines = content.split("\n");
          const header = JSON.parse(lines[0]) as { type?: string; parentSession?: string };
          if (
            header.type === "session" &&
            header.parentSession &&
            sessionPathKey(header.parentSession) === targetPathKey
          ) {
            // Rewrite header with new parentSession
            header.parentSession = parentSessionPath;
            lines[0] = JSON.stringify(header);
            if (parentSessionPath && parentSessionId) {
              for (let index = 1; index < lines.length; index += 1) {
                let entry: { type?: string; customType?: string; data?: unknown };
                try {
                  entry = JSON.parse(lines[index]);
                } catch {
                  continue;
                }
                if (
                  entry.type !== "custom"
                  || entry.customType !== SUBAGENT_META_TYPE
                  || typeof entry.data !== "object"
                  || entry.data === null
                  || Array.isArray(entry.data)
                ) continue;
                entry.data = {
                  ...entry.data,
                  parentSessionId,
                  parentSessionPath,
                };
                lines[index] = JSON.stringify(entry);
                break;
              }
            }
            replaceFileAtomicSync(childPath, lines.join("\n"));
          }
        } catch { /* skip malformed */ }
      }
    } catch { /* skip if dir unreadable */ }

    for (const deletedId of [...deletedSessionIds].reverse()) {
      if (deletedId === id) continue;
      try { await abortSubagent(deletedId); } catch { /* idle or completed */ }
      // The runtime stops the session it owns (flush, MCP, extensions). A session it does not
      // have is already nothing to stop.
      try { await shutdownRuntimeSession(deletedId); } catch { /* not loaded in the runtime */ }
    }
    try { await abortSubagent(id); } catch { /* ordinary session */ }
    try { await shutdownRuntimeSession(id); } catch { /* not loaded in the runtime */ }
    for (const [deletedId, deletedPath] of deletedPaths) {
      try {
        unlinkSync(deletedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      invalidateSessionPathCache(deletedId);
      invalidateSessionManagerCache(deletedPath);
    }
    // Drop their pins and archive times; best effort, the files are already gone.
    try {
      await forgetSessionUiState(deletedSessionIds);
    } catch (error) {
      console.warn(`[pi-web] could not clear the sidebar state of deleted session ${id}: ${errorMessage(error)}`);
    }
    invalidateSessionListCache();
    let folderTrashed = false;
    if (trashChatFolder && sessionCwd && isChatFolderPath(sessionCwd) && existsSync(sessionCwd)) {
      const stillUsed = sessions.some((session) => (
        !deletedSessionIds.has(session.id) && session.cwd && samePath(session.cwd, sessionCwd)
      ));
      if (!stillUsed) {
        await moveFolderToTrash(sessionCwd);
        folderTrashed = true;
      }
    }
    return NextResponse.json({ ok: true, folderTrashed });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
