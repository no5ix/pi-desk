import { NextResponse } from "next/server";
import { existsSync } from "fs";
import { isChatFolderPath, isChatWorkspacePath } from "@/lib/chat-workspace";
import { readChatUnlocked } from "@/lib/chat-unlock";
import { isNetworkExposedServer } from "@/lib/chat-file-access";
import { isLocalRequest } from "@/lib/remote-access";
import { getRuntimeChatAccess, getRpcSession, setRpcChatUnlock } from "@/lib/runtime-client";
import { openSessionManager, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import type { SessionEntry } from "@/lib/types";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface ChatAccess {
  /** Whether this session is a chat at all. */
  chat: boolean;
  /** The chat's own folder; null for a legacy chat. */
  folder: string | null;
  /** The user let this chat use their computer. */
  unlocked: boolean;
  /** Whether the chat can be unlocked: it has a folder and the server is local. */
  available: boolean;
  /**
   * The extension tools this locked chat withholds, by name (`bg_run` of the task manager, say).
   * The page uses it to notice a reply that is about a tool the chat does not give and to offer
   * the switch that exists; empty for an unlocked chat, a project, or a chat not running.
   */
  unavailableTools: string[];
}

async function describeChat(id: string, local = true): Promise<{ access: ChatAccess; filePath: string | undefined } | null> {
  const live = getRpcSession(id);
  // The chat's policy is the runtime's answer when the session is loaded there: it built the
  // session's tools and loaded its extensions, so it is the only one that can say which tools a
  // locked chat is withholding. A chat that is not loaded is answered from its file.
  const runtimeAccess = live?.isAlive() ? await getRuntimeChatAccess(id) : null;
  const filePath = (runtimeAccess?.sessionFile || (live?.isAlive() ? live.sessionFile : undefined)) || await resolveSessionPath(id) || undefined;
  const cwd = runtimeAccess?.cwd || (live?.isAlive() ? live.cwd : undefined)
    || (filePath && existsSync(filePath) ? readSessionHeader(filePath)?.cwd : undefined);
  if (!live?.isAlive() && !filePath) return null;
  if (!cwd || !isChatWorkspacePath(cwd)) {
    return {
      access: { chat: false, folder: null, unlocked: false, available: false, unavailableTools: [] },
      filePath,
    };
  }
  const folder = isChatFolderPath(cwd) ? cwd : null;
  let unlocked = false;
  if (runtimeAccess) unlocked = runtimeAccess.chatUnlocked;
  else if (filePath && existsSync(filePath)) {
    unlocked = readChatUnlocked(openSessionManager(filePath).getEntries() as unknown as SessionEntry[]);
  }
  return {
    access: {
      chat: true,
      folder,
      unlocked,
      available: Boolean(folder) && !isNetworkExposedServer() && local,
      // Only a running chat can answer which of its extensions' tools it withholds; a chat that
      // is not running has asked for nothing.
      unavailableTools: runtimeAccess && !unlocked ? runtimeAccess.withheldToolNames : [],
    },
    filePath,
  };
}

// GET /api/sessions/[id]/chat-access - the chat's folder and whether it may use the computer.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    // Unlocking is offered only where it can be done: on this computer.
    const described = await describeChat(id, isLocalRequest(req));
    if (!described) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    return NextResponse.json(described.access, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

// POST /api/sessions/[id]/chat-access  body: { unlocked: boolean }
// Lets one chat use the user's computer (a shell, files anywhere), or takes that back.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    const body = await req.json() as { unlocked?: unknown };
    if (typeof body.unlocked !== "boolean") {
      return NextResponse.json({ error: "unlocked must be a boolean" }, { status: 400 });
    }
    // Letting a chat use the computer is decided at the computer, not from a phone
    // reaching it through Settings › Remote access. Locking it again is fine from anywhere.
    if (body.unlocked && !isLocalRequest(req)) {
      return NextResponse.json({ error: "A chat can only be allowed to use this computer on the computer itself." }, { status: 403 });
    }
    const described = await describeChat(id);
    if (!described) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    if (!described.access.chat || !described.access.folder) {
      return NextResponse.json({ error: "Only a chat with its own folder can use the computer." }, { status: 400 });
    }
    const changed = await setRpcChatUnlock(id, described.filePath, body.unlocked);
    return NextResponse.json({
      success: true,
      data: { sessionId: changed.sessionId, recreated: changed.recreated, unlocked: body.unlocked },
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
