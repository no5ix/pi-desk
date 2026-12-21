import { isRecord } from "@/lib/is-record";
import { readPiDeskConfigSync, updatePiDeskConfigSync } from "@/lib/pi-desk-config/store.ts";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

const PERSISTED_KEYS = new Set([
  "pi-theme",
  "pi-fonts",
  "pi-locale",
  "pi-sound-enabled",
  "pi-quote-selection-enabled",
  "pi-sidebar-width",
  "pi-right-panel-width",
  "pi-web:project-view-mode",
  "pi-web:file-tree-show-generated",
  "pi-web:sidebar-changes-view-mode",
  "pi-desktop-close-quits",
  "pi-desktop-notify-on-complete",
  "pi-diff-view-mode",
  "pi-web:tasks-mode",
  "pi-web:tasks-calendar-view",
  "pi-web:tasks-calendar-hidden",
  "pi-web:markdown-editing",
  "pi-web:editor-settings",
  "pi-web:editor-keybindings",
  "pi-web:editor-auto-save",
  "pi-web:new-session-supervisor",
  "pi-thinking-expanded",
  "pi-tool-preset",
]);

export async function GET() {
  const config = readPiDeskConfigSync();
  const stored = isRecord(config.uiPreferences) ? config.uiPreferences : {};
  const preferences = Object.fromEntries(
    Object.entries(stored).filter(([key, value]) => PERSISTED_KEYS.has(key) && typeof value === "string"),
  );
  return Response.json({ preferences }, { headers: { "cache-control": "no-store" } });
}

export async function PATCH(request: Request) {
  if (!isApiRequestAllowed(request) || !hasJsonContentType(request)) {
    return Response.json({ error: "Request not allowed" }, { status: 403 });
  }
  let body: unknown;
  try { body = await request.json(); }
  catch { return Response.json({ error: "Invalid JSON body" }, { status: 400 }); }
  if (!isRecord(body) || !isRecord(body.preferences)) {
    return Response.json({ error: "Expected a preferences object" }, { status: 400 });
  }
  const updates: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(body.preferences)) {
    if (!PERSISTED_KEYS.has(key)) continue;
    if (value === null || (typeof value === "string" && value.length <= 100_000)) updates[key] = value as string | null;
  }
  updatePiDeskConfigSync((config) => {
    const current = isRecord(config.uiPreferences) ? { ...config.uiPreferences } : {};
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) delete current[key];
      else current[key] = value;
    }
    config.uiPreferences = current;
  });
  return Response.json({ ok: true, updated: Object.keys(updates).length });
}
