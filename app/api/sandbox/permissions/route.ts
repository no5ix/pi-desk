import { NextResponse } from "next/server";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  PERMISSIONS_FILE_NAME,
  normalizePermissionSettings,
  readPermissionSettings,
} from "@/lib/sandbox/core.mjs";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { mcpRefusalResponse } from "@/lib/mcp-entry-request";
import { ensureRuntime, stopRuntime } from "@/bin/runtime.mjs";
import { restartRuntimeForStrictModeTransition } from "@/lib/sandbox/permissions-runtime.mjs";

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
  // The per-session sandbox policy switch. A legacy `runtimeWritableRoots` key
  // in a PUT body is dropped by normalization (migration), never rejected.
  if (input.mode !== undefined && input.mode !== "off" && input.mode !== "strict") {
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
  try {
    const agentDir = getAgentDir();
    const previousSettings = readPermissionSettings(agentDir);
    const settings = normalizePermissionSettings(input);
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const destination = settingsPath();
    const temporary = destination + "." + process.pid + "." + randomUUID() + ".tmp";
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, destination);
    let runtimeRestarted = false;
    try {
      const transition = await restartRuntimeForStrictModeTransition(
        previousSettings.mode,
        settings.mode,
        { stopRuntime, ensureRuntime },
        { cwd: process.cwd() },
      );
      runtimeRestarted = transition.restarted;
    } catch (error) {
      return mcpRefusalResponse(
        503,
        "runtime-restart",
        "Permissions were saved, but strict session sandboxing is not active because the Pi runtime could not be restarted. " + (error instanceof Error ? error.message : String(error)),
      );
    }
    return NextResponse.json({ ...settings, runtimeRestarted });
  } catch (error) {
    return mcpRefusalResponse(500, "internal", error instanceof Error ? error.message : String(error));
  }
}
