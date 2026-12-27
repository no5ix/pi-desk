import { NextResponse } from "next/server";
import { resolveSessionPath, openSessionManager, buildSessionContext, buildSessionContextAfter } from "@/lib/session-reader";
import { getLiveRpcSession, requestRuntimeSessionView } from "@/lib/runtime-client";
import { runtimeFailureResponse } from "@/lib/runtime-http";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import { resolveSessionPageToolResultBytes } from "@/lib/event-payload-limit";
import type { SessionEntry } from "@/lib/types";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  // `tail` caps the ancestor chain returned (default 50); `before` rewinds the
  // walk start to an older entry so the client can page upward without
  // re-fetching the whole active branch.
  const rawTail = Number(url.searchParams.get("tail"));
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = url.searchParams.get("before") ?? undefined;
  const after = url.searchParams.get("after") ?? undefined;
  // Chat-view loads ask for whole turns so a window never cuts a turn in half;
  // without the flag `tail` is an exact cap on the returned ancestor chain.
  const wholeTurns = url.searchParams.has("wholeTurns");
  if (before && after) {
    return NextResponse.json({ error: "Specify either before or after, not both." }, { status: 400 });
  }

  try {
    const liveRpc = getLiveRpcSession(id);
    const filePath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // A live session is projected in the runtime (`session.view`, context mode): the window the
    // client asked for plus its notices, not the whole transcript. This call is the chat's
    // pagination hot path - every "load earlier" - and it used to re-transfer every entry of
    // the session (and its tree) per page.
    if (liveRpc) {
      const view = await requestRuntimeSessionView(id, {
        mode: "context",
        tail,
        wholeTurns,
        deferThinking,
        deferMedia: deferToolResultImages,
        leafId: leafId ?? null,
        before: before ?? null,
        after: after ?? null,
      });
      if (!view) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      const context = view.noticesContext as { oldestEntryId?: string | null; newestEntryId?: string | null; hasMore?: boolean; hasLater?: boolean; cursorFound?: boolean; branchToken?: string };
      return NextResponse.json({
        context: view.noticesContext, tail, before: before ?? null, after: after ?? null,
        page: { sessionId: id, leafId: view.leafId, before: before ?? null, after: after ?? null, cursor: context.oldestEntryId ?? null, nextCursor: context.newestEntryId ?? null, hasMore: context.hasMore === true, hasLater: context.hasLater === true, cursorFound: context.cursorFound !== false, branchToken: context.branchToken ?? "" },
      });
    }

    const sm = openSessionManager(filePath!);
    // `before` is the oldest entry already on the client; fetch its ancestors
    // only (excludeLeaf) so prepending the page does not duplicate `before`.
    const entries = sm.getEntries();
    // Resolve the active branch once for the entire request. Transcript notices and the page
    // traversal must never observe different leaves if the session changes during this read.
    const activeLeafId = leafId ?? sm.getLeafId();
    const transcriptNotices = readSessionTranscriptNotices({
      entries: entries as unknown as SessionEntry[],
      cwd: sm.getHeader()?.cwd ?? "",
      leafId: activeLeafId,
      models: undefined,
    });
    const pageOptions = {
      deferThinking,
      deferToolResultImages,
      tail,
      excludeLeaf: Boolean(before),
      branchLeafId: activeLeafId,
      wholeTurns,
      sessionId: id,
      payloadLimitBytes: resolveSessionPageToolResultBytes(process.env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES),
    };
    const context = attachTranscriptNotices(after
      ? buildSessionContextAfter(entries as never, activeLeafId, after, pageOptions)
      : buildSessionContext(entries as never, before ?? activeLeafId, pageOptions), transcriptNotices);

    return NextResponse.json({
      context, tail, before: before ?? null, after: after ?? null,
      page: { sessionId: id, leafId: activeLeafId, before: before ?? null, after: after ?? null, cursor: context.oldestEntryId ?? null, nextCursor: context.newestEntryId ?? null, hasMore: context.hasMore === true, hasLater: context.hasLater === true, cursorFound: context.cursorFound !== false, branchToken: context.branchToken ?? "" },
    });
  } catch (error) {
    // History paging rides this route; a runtime outage used to answer a bare 500 with the raw
    // sentence, and the sentinel just stopped spinning with no message. The runtime's failures
    // answer 503/504 with their name, so the client can say what happened.
    const failure = runtimeFailureResponse(error, "the session history could not be read");
    if (failure) return NextResponse.json(failure.body, { status: failure.status });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
