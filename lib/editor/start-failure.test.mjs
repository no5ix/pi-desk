import assert from "node:assert/strict";
import test from "node:test";

const { classifyEditorStartFailure, isStaleEditorModuleFailure, recentStaleReloads, reloadForStaleEditorModules, STALE_RELOAD_MAX, STALE_RELOAD_WINDOW_MS } = await import("./start-failure.ts");

/**
 * The sentence a reader never sees.
 *
 * Monaco instantiates every editor contribution inside `editor.create()`, and its
 * strict instantiation service answers a missing service by throwing. The panel is
 * left with an empty editor box and no other trace, and the report that reaches a
 * developer is a stack in a dev terminal naming `ICodeLensCache`.
 *
 * The failure is the page's, not the document's: it is what a dev page looks like
 * once the module graph it loaded no longer matches the one the server is serving
 * (a hot update, a server restarted under an open page, a build directory that
 * outlived a dependency change), and the two copies of Monaco's platform module
 * each own a service registry. The classifier is the app's one chance to say that,
 * and these are the exact messages it must recognise — all five from one report,
 * one service per contribution family.
 */
const REPORTED = [
  "[createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.",
  "[createInstance] InlayHintsController depends on UNKNOWN service IInlayHintsCache.",
  "[createInstance] DropIntoEditorController depends on UNKNOWN service treeViewsDndService.",
  "[createInstance] SuggestController depends on UNKNOWN service ISuggestMemories.",
  "[createInstance] CodeActionController depends on UNKNOWN service actionWidgetService.",
];

test("every reported Monaco service failure reads as a stale page", () => {
  for (const message of REPORTED) {
    const failure = classifyEditorStartFailure(new Error(message));
    assert.equal(failure.reason, "stale-modules", message);
    assert.equal(failure.detail, message);
  }
});

test("the failure survives the shapes a rejected promise takes", () => {
  const message = REPORTED[0];
  assert.equal(classifyEditorStartFailure(message).reason, "stale-modules");
  assert.equal(classifyEditorStartFailure({ message }).reason, "stale-modules");
  assert.ok(isStaleEditorModuleFailure(message));
});

test("a failure the app cannot explain keeps its own words", () => {
  const failure = classifyEditorStartFailure(
    new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:30141/app.js"),
  );
  assert.equal(failure.reason, "unknown");
  assert.match(failure.detail, /Failed to fetch dynamically imported module/);
});

test("a message that only mentions a service is not a stale graph", () => {
  // The rule needs the whole phrase: a tokenizer that names a service, a worker
  // that says it does not know one, and a thrown string about an unknown
  // registration are all ordinary failures a reload would not repair.
  for (const message of [
    "Unknown service worker scope",
    "the editor asked for a service and got none",
    "actionWidgetService is not available in this build",
  ]) {
    assert.equal(classifyEditorStartFailure(new Error(message)).reason, "unknown", message);
    assert.equal(isStaleEditorModuleFailure(message), false, message);
  }
});

test("a value that carries no message is still a failure", () => {
  for (const value of [undefined, null, 0, {}, new Error("")]) {
    const failure = classifyEditorStartFailure(value);
    assert.equal(failure.reason, "unknown");
    assert.equal(failure.detail, "");
  }
});

/**
 * The self-reload, and the budget that keeps it from becoming a reload loop.
 *
 * The failure is the page's, and a reload is the only thing that rebuilds its
 * modules, so the app takes the gesture rather than making the reader find it in a
 * row. That is only safe while it is bounded: the reload **causes** the next page
 * load, so a counter kept in a module variable is no budget at all — the record has
 * to survive the navigation, and a page that fails again after its budget is spent
 * has to stop and leave the row behind.
 */
function envOf(record, now = 1_000_000) {
  const calls = [];
  const env = {
    now: () => now,
    read: () => record,
    write: (value) => { calls.push(["write", value]); record = value; },
    reload: () => { calls.push(["reload"]); },
  };
  return { env, calls, recordOf: () => record };
}

test("a stale failure reloads the page, twice in a window, and then stops", () => {
  const { env, calls } = envOf(null);
  const reloaded = [];
  for (let i = 0; i < STALE_RELOAD_MAX + 2; i++) reloaded.push(reloadForStaleEditorModules(env));
  assert.deepEqual(reloaded, [true, true, false, false], "the budget is spent by the reloads it caused");
  assert.equal(calls.filter(([name]) => name === "reload").length, STALE_RELOAD_MAX);
  assert.equal(calls.filter(([name]) => name === "write").length, STALE_RELOAD_MAX);
});

test("the record is written before the reload, because the reload starts the next page", () => {
  const { env, calls } = envOf(null);
  assert.equal(reloadForStaleEditorModules(env), true);
  assert.deepEqual(calls.map(([name]) => name), ["write", "reload"]);
});

test("a window full of older reloads is a fresh budget", () => {
  const now = 10 * STALE_RELOAD_WINDOW_MS;
  const { env } = envOf({ at: [now - STALE_RELOAD_WINDOW_MS - 1, now - STALE_RELOAD_WINDOW_MS - 2] }, now);
  assert.equal(reloadForStaleEditorModules(env), true);
});

test("the record keeps only usable stamps, and the window is what bounds it", () => {
  const now = 1_000_000;
  assert.deepEqual(recentStaleReloads(null, now), []);
  assert.deepEqual(recentStaleReloads({}, now), []);
  assert.deepEqual(recentStaleReloads({ at: "not-a-list" }, now), []);
  assert.deepEqual(recentStaleReloads({ at: [now - 1000, "x", null, NaN, Infinity, now - STALE_RELOAD_WINDOW_MS - 1] }, now), [now - 1000]);
  // A stamp in the future (a clock that moved) counts against the budget: the
  // direction that cannot produce a reload loop.
  assert.deepEqual(recentStaleReloads({ at: [now + 60_000] }, now), [now + 60_000]);
});

test("broken storage costs the budget, never the reload", () => {
  const reloads = [];
  const throwing = {
    now: () => 1,
    read: () => { throw new Error("SecurityError: localStorage is disabled"); },
    write: () => { throw new Error("QuotaExceededError"); },
    reload: () => reloads.push(1),
  };
  assert.equal(reloadForStaleEditorModules(throwing), true);
  assert.deepEqual(reloads, [1]);
});
