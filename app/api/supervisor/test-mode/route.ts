import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { mcpRefusalResponse } from "@/lib/mcp-entry-request";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  isSupervisorTestSettings,
  readSupervisorTestSettings,
  writeSupervisorTestSettings,
  SUPERVISOR_TEST_MODE_TIMEOUT_MS,
} from "@/lib/supervisor-settings";

export const dynamic = "force-dynamic";

/**
 * The supervisor's **Test Mode** (`lib/supervisor-settings.ts`), read and written on its own because it is
 * a different kind of setting from the thresholds: it applies the moment it is written (no Save, no
 * Discard), and it never rewrites the thresholds — it overlays them.
 *
 * The response carries `testTimeoutMs` so the page can say what the mode will do in numbers the app owns,
 * without a client component importing the settings module (which reads `settings.json` off the disk).
 */
export async function GET() {
  try {
    const settings = await readSupervisorTestSettings();
    return NextResponse.json({ ...settings, testTimeoutMs: SUPERVISOR_TEST_MODE_TIMEOUT_MS });
  } catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return mcpRefusalResponse(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return mcpRefusalResponse(415, "content-type", "Content-Type must be application/json");
  let body: unknown;
  try { body = await req.json(); } catch { return mcpRefusalResponse(400, "invalid-request", "Invalid JSON body"); }
  if (!isSupervisorTestSettings(body)) {
    return mcpRefusalResponse(400, "invalid-request", 'Expected mode "off" | "standin" | "judge", intervention "steer" | "stop", overrideRefusals boolean');
  }
  try {
    const current = await readSupervisorTestSettings();
    const saved = await writeSupervisorTestSettings({ ...current, ...(body as object) });
    return NextResponse.json({ ...saved, testTimeoutMs: SUPERVISOR_TEST_MODE_TIMEOUT_MS });
  } catch (error) { return mcpRefusalResponse(500, "internal", errorMessage(error)); }
}
