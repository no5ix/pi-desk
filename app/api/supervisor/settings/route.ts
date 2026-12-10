import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { mcpRefusalResponse } from "@/lib/mcp-entry-request";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { readSupervisorTimeouts, writeSupervisorTimeouts, isSupervisorTimeouts } from "@/lib/supervisor-settings";

export const dynamic = "force-dynamic";

export async function GET() {
  try { return NextResponse.json(await readSupervisorTimeouts()); }
  catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return mcpRefusalResponse(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return mcpRefusalResponse(415, "content-type", "Content-Type must be application/json");
  let body: unknown;
  try { body = await req.json(); } catch { return mcpRefusalResponse(400, "invalid-request", "Invalid JSON body"); }
  if (!isSupervisorTimeouts(body)) return mcpRefusalResponse(400, "invalid-request", "Expected integer timeout values in milliseconds from 0 to 86400000");
  try {
    const current = await readSupervisorTimeouts();
    return NextResponse.json(await writeSupervisorTimeouts({ ...current, ...body }));
  } catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}