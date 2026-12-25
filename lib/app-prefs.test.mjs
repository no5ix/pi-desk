import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("tasks-mode is browser-local only and never synced to pi-desk-conf.json", async () => {
  const { APP_PREF_KEYS, PERSISTED_APP_PREF_KEYS } = await import("./app-prefs.ts");
  assert.equal(APP_PREF_KEYS.tasksMode, "pi-web:tasks-mode");
  assert.equal(PERSISTED_APP_PREF_KEYS.has(APP_PREF_KEYS.tasksMode), false);
  // The calendar range and filter stay durable; only the mode moved.
  assert.equal(PERSISTED_APP_PREF_KEYS.has(APP_PREF_KEYS.tasksCalendarView), true);
  assert.equal(PERSISTED_APP_PREF_KEYS.has(APP_PREF_KEYS.tasksCalendarHidden), true);
  // The server allowlist must agree, or an old client could re-save the key.
  const route = readFileSync(new URL("../app/api/pi-desk-config/preferences/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /pi-web:tasks-mode/);
});
