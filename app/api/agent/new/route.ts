import { NextResponse } from "next/server";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { allowFileRoot } from "@/lib/file-access";
import { cacheSessionPath, invalidateSessionListCache } from "@/lib/session-reader";
import { reserveRpcSession, startRpcSession } from "@/lib/runtime-client";
import { runtimeHttpFailure } from "@/lib/runtime-http";
import { ensureChatWorkspace, isChatWorkspacePath } from "@/lib/chat-workspace";
import { updateSessionUiState } from "@/lib/session-ui-state";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorMessage } from "@/lib/errors";

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (isThinkingLevel(value)) return value;
  throw new Error(`Invalid thinking level: ${String(value)}`);
}
// POST /api/agent/new  body: { cwd: string; type: string; message?: string; ... }
// Spawns a brand-new pi session. Most calls immediately send the first command;
// type:"ensure_session" reserves a durable session id/file without starting the agent.
// Returns Pi's real session id; the composer already holds its selected model/thinking state.
// A `supervisor: false` in the body is the new-session page's dot: the reader switched the supervisor
// off for a conversation that had no id to write a record for, and this is the call that mints the id,
// so the record is written here — with the id, before any run of that conversation can end.
export async function POST(req: Request) {
  let commandType: string | undefined;
  let promptAccepted = false;
  try {
    const body = await req.json() as { cwd?: string; [key: string]: unknown };
    const { cwd, ...command } = body;
    const chatWorkspace = typeof cwd === "string" && isChatWorkspacePath(cwd);
    commandType = typeof command.type === "string" ? command.type : undefined;

    if (!cwd || typeof cwd !== "string") {
      return NextResponse.json({
        error: "cwd is required",
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    if (chatWorkspace) await ensureChatWorkspace();
    if (!existsSync(cwd)) {
      return NextResponse.json({
        ...cwdMissingBody(cwd),
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }

    // Use a one-time key so startRpcSession's lock doesn't conflict with real session ids
    const { provider, modelId, toolNames: requestedToolNames, thinkingLevel, supervisor: requestedSupervisor, ...promptCommand } = command as { provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: unknown; supervisor?: unknown; [key: string]: unknown };
    if ((provider && !modelId) || (!provider && modelId)) {
      throw new Error("provider and modelId must be provided together");
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);
    // A chat has no tool preset. Ignore a stale or hand-crafted client selection:
    // the workspace policy (lib/chat-workspace-policy.ts) decides, server-side.
    const toolNames = chatWorkspace ? undefined : requestedToolNames;

    const startOptions = {
      ...(toolNames ? { toolNames } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
    };

    // Send Later needs a real id and a durable session file, not a fully initialized
    // AgentSession. Reserving writes Pi's header and the user's initial tool/model choices;
    // extensions and model services remain unloaded until the first real session operation.
    // A runtime restart can reopen the reserved transcript without minting a different id.
    if (promptCommand.type === "ensure_session") {
      const reserved = await reserveRpcSession(cwd, startOptions);
      cacheSessionPath(reserved.sessionId, reserved.sessionFile);
      allowFileRoot(reserved.cwd || cwd);
      invalidateSessionListCache();

      // Persist the new-session page's supervisor choice before any session wrapper is created.
      if (requestedSupervisor === false) {
        try {
          await updateSessionUiState({ action: "set-supervisor", ids: [reserved.sessionId], supervisor: false });
        } catch (error) {
          console.warn(`[pi-web] the new session ${reserved.sessionId} could not be stored as unsupervised: ${errorMessage(error)}`);
        }
      }

      // No AgentSession is created here. The first real session operation (a normal prompt,
      // an explicit System/Tools read, or the scheduled run) opens this reserved file through
      // the ordinary session.start path. This keeps extension and model initialization out of
      // the Send Later gesture entirely.

      return NextResponse.json({
        success: true,
        sessionId: reserved.sessionId,
        data: null,
        model: null,
        thinkingLevel: null,
      });
    }

    // Must be unique per request: startRpcSession coalesces concurrent callers
    // that share a key onto one session. Date.now() (ms resolution) collides for
    // requests in the same millisecond, merging two new sessions into one.
    const tempKey = `__new__${randomUUID()}`;
    const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
      ...startOptions,
      // A real prompt follows in this very request: start the MCP servers now so
      // their cold start overlaps the session's birth, not the first reply (ADR 0006).
      warmMcp: true,
    });

    // Keep the files-route allowed-roots cache (see app/api/files/[...path]/route.ts)
    // in sync so the new cwd is immediately readable via /api/files. Without this,
    // a file request under a brand-new cwd would 403 for up to the cache TTL.
    allowFileRoot(session.cwd || cwd);
    invalidateSessionListCache();

    // The new-session page's dot flipped off: record it for the id this call just minted, so the
    // conversation is unsupervised from its first run — the announcer (`lib/task-completion-server.ts`)
    // and the runtime's supervisor (`lib/agent-supervisor.ts`) both read this file at a run's end. On is
    // the absence of a record, so only off is written. A record that will not write never breaks the
    // session: the conversation keeps the app's default (supervised), and the dot reads the record.
    if (requestedSupervisor === false) {
      try {
        await updateSessionUiState({ action: "set-supervisor", ids: [realSessionId], supervisor: false });
      } catch (error) {
        console.warn(`[pi-web] the new session ${realSessionId} could not be stored as unsupervised: ${errorMessage(error)}`);
      }
    }

    // Put the prompt on the runtime first, then read the optional display state
    // concurrently. get_state waits for extension binding; awaiting it first (or waiting
    // for it before starting the prompt) made a first prompt sit behind MCP/extension
    // startup even though the composer had already shown its optimistic user row.
    // promptAccepted is set as soon as admission answers, before the state read: if that
    // read fails, the client reconciles a run the runtime may have accepted instead of
    // restoring a prompt that could land twice.
    const promptResult = session.send(promptCommand);
    const stateRead = session.send({ type: "get_state" });
    stateRead.catch(() => undefined);
    const result = await promptResult;
    promptAccepted = promptCommand.type === "prompt";
    const state = await stateRead as {
      model?: { id: string; provider: string };
      thinkingLevel?: string;
    };

    return NextResponse.json({
      success: true,
      sessionId: realSessionId,
      data: result,
      model: state.model
        ? { provider: state.model.provider, modelId: state.model.id }
        : null,
      thinkingLevel: state.thinkingLevel,
    });
  } catch (error) {
    // A runtime that is not answering is not a broken request. The status says "the server side is
    // not ready" and the body carries the runtime's own sentence, which is what the composer shows;
    // a bare 500 left the reader with `HTTP 500` and no idea that the session process was down. A
    // prompt that never reached a session stays a `prompt_rejected`, so its text goes back to the box.
    const rejected = commandType === "prompt" && !promptAccepted;
    const failure = runtimeHttpFailure(error, "the Pi SDK runtime did not answer the new session");
    if (failure) {
      return NextResponse.json(
        { ...failure.body, ...(rejected ? { code: "prompt_rejected", accepted: false } : {}) },
        { status: failure.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json({
      error: errorMessage(error),
      ...(rejected
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}
