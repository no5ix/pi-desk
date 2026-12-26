import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { mcpRefusalResponse } from "@/lib/mcp-entry-request";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { isSupervisorLimits, readSupervisorLimits, writeSupervisorLimits } from "@/lib/supervisor-settings";

export const dynamic = "force-dynamic";

export async function GET() {
  try { return NextResponse.json(await readSupervisorLimits()); }
  catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return mcpRefusalResponse(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return mcpRefusalResponse(415, "content-type", "Content-Type must be application/json");
  let body: unknown;
  try { body = await req.json(); } catch { return mcpRefusalResponse(400, "invalid-request", "Invalid JSON body"); }
  if (!isSupervisorLimits(body)) return mcpRefusalResponse(400, "invalid-request", "Expected an integer maxAttempts from 1 to 1000");
  try {
    const current = await readSupervisorLimits();
    return NextResponse.json(await writeSupervisorLimits({ ...current, ...body }));
  } catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}
