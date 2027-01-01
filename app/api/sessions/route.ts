import { NextResponse } from "next/server";
import { jsonResponse } from "@/lib/json-response";
import {
  attachSessionProjectInfo,
  getSessionListVersion,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
} from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
  withSubagentDisplayStatus,
} from "@/lib/runtime-client";
import { startServerPerf } from "@/lib/perf";
import { attachScheduledRelations } from "@/lib/scheduled-tasks/run-index";
import { attachSupervisorEvaluatorRelations, collectLiveEvaluatorParents, deriveEvaluatorParentsForList, evaluatorInspectingFromTail, readFileTailSync, supervisorEvaluatorParentIndex } from "@/lib/supervisor-evaluator-store";
import { attachSentinelRelations } from "@/lib/sentinel-store";
import { ensureChatWorkspace, pruneEmptyChatFolders } from "@/lib/chat-workspace";
import { allowFileRoot } from "@/lib/file-access";
import { sessionListFirstMessage } from "@/lib/slash-display";

export const dynamic = "force-dynamic";

// Chat folders of composers that never sent anything are swept now and then, not on every poll.
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastChatFolderPrune = 0;

export async function GET(req: Request) {
  const perf = startServerPerf("GET /api/sessions");
  try {
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";
    // `summary=1` serves header/stat metadata so the sidebar can paint without
    // waiting for every session transcript to be parsed.
    const summary = searchParams.get("summary") === "1";
    perf?.span("start");
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const [persistedSessions, runtimeList, chatWorkspaceCwd] = await Promise.all([
      persistedSessionsPromise,
      // The runtime's live sessions first (they are the ones with state the disk file does not
      // have), merged with the disk scan by the caller. `getSessionListVersion` is captured above
      // so a mutation during the scan still asks for a refresh.
      //
      // A runtime that is not answering is news, not a reason to show the reader no conversations:
      // the disk scan is the list, and the runtime only adds the live state to it. Thrown here, the
      // whole route answered 500 and the sidebar said "Could not load conversations" over an empty
      // `Projects (0)` while every session file was on disk and readable.
      getRpcSessionInfos().then(attachSessionProjectInfo).then(
        (sessions) => ({ ok: true as const, sessions }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      ensureChatWorkspace(),
    ]);
    const runtimeSessions = runtimeList.ok ? runtimeList.sessions : [];
    allowFileRoot(chatWorkspaceCwd);
    if (Date.now() - lastChatFolderPrune > PRUNE_INTERVAL_MS) {
      lastChatFolderPrune = Date.now();
      // A folder some session points at is a real chat's, empty or not.
      const inUse = new Set<string>();
      for (const session of [...persistedSessions, ...runtimeSessions]) if (session.cwd) inUse.add(session.cwd);
      void pruneEmptyChatFolders(undefined, { keep: inUse }).catch(() => undefined);
    }
    perf?.span("scan+projects");
    const merged = withSubagentDisplayStatus(attachScheduledRelations(mergeSessionLists(persistedSessions, runtimeSessions)));
    // Legacy records still pair their worker with a persistent evaluator. New one-shot forks
    // carry a hidden parent marker in their JSONL tail; the resolver also handles summary rows
    // whose session_info name is deferred and replaces their generic `fork` relation. Without
    // this, evaluator children would paint as top-level rows beside the worker they judge.
    // Live runtime relations also cover output that buries the tail marker during a run.
    const evaluatorParents = collectLiveEvaluatorParents(runtimeSessions, supervisorEvaluatorParentIndex());
    for (const [evaluatorId, workerId] of deriveEvaluatorParentsForList(merged, evaluatorParents)) {
      evaluatorParents.set(evaluatorId, workerId);
    }
    const sessions = attachSentinelRelations(attachSupervisorEvaluatorRelations(merged, evaluatorParents))
      .map((session) => {
        const firstMessage = sessionListFirstMessage(session.firstMessage);
        return firstMessage === session.firstMessage ? session : { ...session, firstMessage };
      })
      // The evaluator's own running mark, read from its transcript: the brief delivered and the
      // verdict not yet written is the inspection in flight, the same fact the chat prints
      // `Waiting for model…` over. The sidebar draws the refresh icon on it when the live registry
      // says nothing — a slow local model's inspection outlives the wrapper's reporting window.
      .map((session) => (session.relation?.kind === "evaluator" && session.path
        ? { ...session, relation: { ...session.relation, inspecting: evaluatorInspectingFromTail(readFileTailSync(session.path)) } }
        : session));
    const payload = {
      sessions,
      sessionListVersion,
      // The mirrored live state is the runtime's news. While it is not answering, the mirror is a
      // memory: report no running session rather than a run that ended an hour ago, and name the
      // outage so the page can pair its list with the runtime chip's sentence.
      runningSessionIds: runtimeList.ok ? getRunningRpcSessionIds() : [],
      awaitingInputSessionIds: runtimeList.ok ? getAwaitingInputRpcSessionIds() : [],
      completionNotificationSuppressedSessionIds: runtimeList.ok
        ? getCompletionNotificationSuppressedRpcSessionIds()
        : [],
      runtimeAvailable: runtimeList.ok,
      ...(runtimeList.ok
        ? {}
        : { runtimeError: runtimeList.error instanceof Error ? runtimeList.error.message : String(runtimeList.error) }),
      chatWorkspaceCwd,
    };
    return perf?.attach(jsonResponse(
      req,
      payload,
      { headers: { "Cache-Control": "no-store" } },
    )) ?? jsonResponse(
      req,
      payload,
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
