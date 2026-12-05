import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { classifyEditorStartFailure, isStaleEditorModuleFailure, recentStaleReloads, reloadForStaleEditorModules, STALE_RELOAD_MAX, STALE_RELOAD_WINDOW_MS, installStaleEditorGate, staleEditorMessageFromEvent, STALE_EDITOR_ERROR_EVENT, STALE_EDITOR_GATE_SCRIPT } = await import("./start-failure.ts");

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

/**
 * The asynchronous half: a contribution that fails outside `editor.create()`.
 *
 * Monaco builds the eager contributions inside the create call — the half the tests
 * above classify — and the rest lazily, in an idle callback. A lazy contribution whose
 * service is missing (the same stale page, the same sentence) is routed to
 * `onUnexpectedError`, whose default handler rethrows it in a `setTimeout`: an uncaught
 * `error` event on the page, in a console and a dev overlay the reader is not looking
 * at. The gate is `lib/cancellation-gate.ts`'s shape — a narrow rule over the page's
 * `error` event, installed in the head so it precedes Next's own listener — and these
 * are the messages it must take, and leave alone.
 */
function errorEvent(message, error) {
  const event = new Event("error", { cancelable: true, bubbles: false });
  Object.defineProperty(event, "message", { value: message, enumerable: true });
  if (error !== undefined) Object.defineProperty(event, "error", { value: error, enumerable: true });
  return event;
}

/** The smallest thing that behaves like `window` for this rule. */
function fakeWindow() {
  const listeners = [];
  const dispatched = [];
  return {
    listeners,
    dispatched,
    addEventListener(_type, listener) { listeners.push(listener); },
    removeEventListener(_type, listener) {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    },
    dispatchEvent(event) { dispatched.push(event); return true; },
    /**
     * Dispatch an `error` event in registration order, and honour `stopImmediatePropagation`:
     * a listener registered after the gate models the dev overlay's own, and must not see
     * what the gate took out of the chain. Returns the event, so `defaultPrevented` is
     * readable.
     */
    dispatchError(message, error, late = []) {
      const event = errorEvent(message, error);
      let stopped = false;
      const original = event.stopImmediatePropagation.bind(event);
      event.stopImmediatePropagation = () => {
        stopped = true;
        original();
      };
      for (const listener of [...listeners, ...late]) {
        if (stopped) break;
        listener(event);
      }
      return { event };
    },
  };
}

/** Run the head script's text against a target, the way the document's head runs it. */
function runHeadScript(script, target) {
  new Function("window", script)(target);
}

test("the message is read from the shapes an error event takes", () => {
  const message = REPORTED[0];
  assert.equal(staleEditorMessageFromEvent({ message, error: new Error(message) }), message);
  assert.equal(staleEditorMessageFromEvent({ message }), message);
  assert.equal(staleEditorMessageFromEvent({ error: message }), message);
  assert.equal(staleEditorMessageFromEvent({ error: { message } }), message);
  assert.equal(staleEditorMessageFromEvent({}), "");
  assert.equal(staleEditorMessageFromEvent({ message: undefined, error: undefined }), "");
});

test("the gate takes the stale-graph exception, raises the notice, and nothing else", () => {
  const target = fakeWindow();
  installStaleEditorGate(target);

  for (const message of REPORTED) {
    const { event } = target.dispatchError(message);
    assert.equal(event.defaultPrevented, true, message);
    const notice = target.dispatched.at(-1);
    assert.equal(notice.type, STALE_EDITOR_ERROR_EVENT, message);
    assert.equal(notice.detail.message, message, message);
  }

  const before = target.dispatched.length;
  for (const message of [
    "Unknown service worker scope",
    "the editor asked for a service and got none",
    "Cannot read properties of undefined",
  ]) {
    const { event } = target.dispatchError(message);
    assert.equal(event.defaultPrevented, false, message);
  }
  assert.equal(target.dispatched.length, before, "a real failure raises no notice");
});

test("the gate cuts the chain, so a listener registered after it never sees the exception", () => {
  for (const install of ["module", "head script"]) {
    const target = fakeWindow();
    if (install === "module") installStaleEditorGate(target);
    else runHeadScript(STALE_EDITOR_GATE_SCRIPT, target);

    // The dev overlay's shape: a listener the app does not own, registered later.
    const seen = [];
    const late = (event) => seen.push(event.message);
    target.dispatchError(REPORTED[0], undefined, [late]);
    assert.deepEqual(seen, [], `${install}: the stale exception must not reach a later listener`);

    target.dispatchError("a read that really failed", undefined, [late]);
    assert.deepEqual(seen, ["a read that really failed"],
      `${install}: every other error is dispatched in full`);
  }
});

test("the gate is installed once, and its stop gives the reporting back", () => {
  const target = fakeWindow();
  const stop = installStaleEditorGate(target);
  installStaleEditorGate(target);
  assert.equal(target.listeners.length, 1, "a second install adds no listener");

  stop();
  assert.equal(target.listeners.length, 0, "the stop takes the listener off");
  assert.equal(target.dispatchError(REPORTED[0]).event.defaultPrevented, false,
    "with the gate off, the page reports the exception");

  installStaleEditorGate(target);
  assert.equal(target.dispatchError(REPORTED[0]).event.defaultPrevented, true, "the gate can be installed again");
});

test("the gate defers to the head script, which shares the flag", () => {
  const target = fakeWindow();
  // The head script's own shape: the flag set, the listener attached by the script.
  runHeadScript(STALE_EDITOR_GATE_SCRIPT, target);
  installStaleEditorGate(target);
  assert.equal(target.listeners.length, 1, "the module install does not add a second listener");
  assert.equal(target.dispatchError(REPORTED[0]).event.defaultPrevented, true);
});

test("the head script's rule is the module's rule, on every case", () => {
  // The payload here is a stub event, not a browser `ErrorEvent`: this measures the rule
  // the script carries. The browser's real event, the app's real install, and the repair
  // the notice drives are measured in `e2e/editor-start-failure.mjs`.
  for (const message of [...REPORTED, "Unknown service worker scope", "Cannot read properties of undefined"]) {
    const scripted = fakeWindow();
    runHeadScript(STALE_EDITOR_GATE_SCRIPT, scripted);
    const { event } = scripted.dispatchError(message);
    assert.equal(event.defaultPrevented, isStaleEditorModuleFailure(message), `the head script agrees on: ${message}`);
  }
});

test("the head script installs once, with only window on the page", () => {
  const target = fakeWindow();
  runHeadScript(STALE_EDITOR_GATE_SCRIPT, target);
  runHeadScript(STALE_EDITOR_GATE_SCRIPT, target);
  assert.equal(target.listeners.length, 1, "a script that runs twice adds one listener");
  assert.equal(target.__piStaleEditorGate, true, "the flag is set, so the module's install defers");
});

test("the document's head carries the gate, so it precedes the dev overlay", async () => {
  const layout = await readFile("app/layout.tsx", "utf8");
  assert.ok(
    layout.includes("STALE_EDITOR_GATE_SCRIPT"),
    "app/layout.tsx must install the gate in the head: Next's listener comes from a deferred module script and ignores defaultPrevented",
  );
  const at = layout.indexOf("STALE_EDITOR_GATE_SCRIPT");
  const body = layout.indexOf("{children}");
  assert.ok(at > 0 && body > 0 && at < body, "the script is in the head, above the body");
  assert.ok(STALE_EDITOR_GATE_SCRIPT.includes("__piStaleEditorGate"), "the script shares the install flag with the module");
});

test("the editor installs the gate where Monaco is loaded, and answers its notice", async () => {
  const source = await readFile("components/CodeEditor.tsx", "utf8");
  assert.ok(
    source.includes("installStaleEditorGate()"),
    "the editor module must install the gate with Monaco: a page that hosts the editor without the root layout still gets the rule",
  );
  const load = source.indexOf("function loadMonaco");
  const install = source.indexOf("installStaleEditorGate()");
  assert.ok(load > 0 && install > load, "the install sits in the Monaco load, beside the cancellation gate");
  assert.ok(
    source.includes("STALE_EDITOR_ERROR_EVENT"),
    "the editor listens for the gate's notice and routes it into the same reporter",
  );
});
