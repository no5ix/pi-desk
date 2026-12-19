import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  PERMISSIONS_FILE_NAME,
  normalizePermissionSettings,
  readPermissionSettings,
  SANDBOX_MODE_OFF,
  SANDBOX_MODE_STRICT,
} from "@/lib/sandbox/core.mjs";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { mcpRefusalResponse } from "@/lib/mcp-entry-request";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function settingsPath() {
  return join(getAgentDir(), PERMISSIONS_FILE_NAME);
}

export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return mcpRefusalResponse(403, "request-denied", "Untrusted API request");
  }
  try {
    return NextResponse.json(readPermissionSettings(getAgentDir()));
  } catch (error) {
    return mcpRefusalResponse(500, "internal", error instanceof Error ? error.message : String(error));
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return mcpRefusalResponse(403, "request-denied", "Untrusted API request");
  }
  if (!hasJsonContentType(req)) {
    return mcpRefusalResponse(415, "content-type", "Content-Type must be application/json");
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return mcpRefusalResponse(400, "invalid-request", "Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return mcpRefusalResponse(400, "invalid-request", "Expected a permissions object");
  }
  const input = body as Record<string, unknown>;
  if (input.mode !== SANDBOX_MODE_OFF && input.mode !== SANDBOX_MODE_STRICT) {
    return mcpRefusalResponse(400, "invalid-request", "mode must be off or strict");
  }
  for (const key of ["writableRoots", "denyRead"] as const) {
    if (!Array.isArray(input[key]) || input[key].some((item) => typeof item !== "string" || !item.trim() || item.length > 4096 || item.includes(String.fromCharCode(0)))) {
      return mcpRefusalResponse(400, "invalid-request", key + " must be an array of non-empty strings");
    }
    if (input[key].length > 128) {
      return mcpRefusalResponse(400, "invalid-request", key + " may contain at most 128 entries");
    }
  }
  // Backward-compatible: older clients may not send this new, optional ceiling.
  if (input.approvedSessionRoots !== undefined
    && (!Array.isArray(input.approvedSessionRoots)
      || input.approvedSessionRoots.some((item) => typeof item !== "string" || !item.trim() || item.length > 4096 || item.includes(String.fromCharCode(0)))
      || input.approvedSessionRoots.length > 128)) {
    return mcpRefusalResponse(400, "invalid-request", "approvedSessionRoots must be an array of at most 128 non-empty strings");
  }

  try {
    const agentDir = getAgentDir();
    const settings = normalizePermissionSettings(input);
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const destination = settingsPath();
    const temporary = destination + "." + process.pid + "." + randomUUID() + ".tmp";
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, destination);
    return NextResponse.json(settings);
  } catch (error) {
    return mcpRefusalResponse(500, "internal", error instanceof Error ? error.message : String(error));
  }
}
