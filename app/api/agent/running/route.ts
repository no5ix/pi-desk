import { NextResponse } from "next/server";
import { getSessionListVersion } from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRunningRpcSessionIds,
  getSessionIdsWithUnsettledSubagentRuns,
} from "@/lib/runtime-client";
import { getSessionUiStateRevision } from "@/lib/session-ui-state";

export const dynamic = "force-dynamic";

// GET /api/agent/running - Lightweight snapshot for visible-tab polling.
// sessionUiStateRevision (null when unreadable) tells the sidebar its pins and
// archive changed elsewhere; it costs one stat while the file is unchanged.
// subagentsActiveSessionIds: sessions whose subagents can still start a run
// there, so the sidebar announces their completion only after the last one.
//
// The subagent answer comes from the runtime client, not from
// `lib/subagent-runtime.ts`. That module owns the run map, and the runs are made in
// the Pi SDK runtime process: read in *this* process its map is always empty, so the
// route answered "no subagents active" for every session (the sidebar's completion
// gate and the stream-keep hint both lost their signal). Importing it here also put
// the whole subagent chain — the SDK's AgentSession factory, the profile resolver,
// the prompt planner, the skills binding, the input loader — into a route every
// visible tab polls: measured +157 MB RSS and +392 ms of module load over the SDK
// import alone, for an answer that can only be empty.
export async function GET() {
  return NextResponse.json(
    {
      sessionListVersion: getSessionListVersion(),
      runningSessionIds: getRunningRpcSessionIds(),
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
      subagentsActiveSessionIds: getSessionIdsWithUnsettledSubagentRuns(),
      sessionUiStateRevision: getSessionUiStateRevision(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
