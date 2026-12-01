import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function loadSubject() {
  return import("./cancellation-gate.ts");
}

/** A rejection the way the page delivers one: a cancelable event with a `reason`. */
function rejectionEvent(reason) {
  const event = new Event("unhandledrejection", { cancelable: true, bubbles: false });
  Object.defineProperty(event, "reason", { value: reason, enumerable: true });
  return event;
}

/** The smallest thing that behaves like `window` for this rule. */
function fakeWindow() {
  const listeners = [];
  return {
    listeners,
    addEventListener(_type, listener) { listeners.push(listener); },
    removeEventListener(_type, listener) {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    },
    /**
     * Dispatch in registration order, and honour `stopImmediatePropagation`: a listener
     * registered after the gate models the dev overlay's own, and must not see what the
     * gate took out of the chain. Returns the event, so `defaultPrevented` is readable.
     */
    dispatch(reason, late = []) {
      const event = rejectionEvent(reason);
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

/** Monaco's own: `super("Canceled")` then `this.name = this.message`. */
function monacoCancellation() {
  return Object.assign(new Error("Canceled"), { name: "Canceled" });
}

/** WebKit's cancelled-operation `DOMException`, the shape `lib/fetch-timeout.ts` met. */
function webkitCancellation() {
  return new DOMException("Canceled", "Canceled");
}

/**
 * The table the rule is asked of, and the answer each one must get. The false rows are
 * the point: a gate that swallows these is how a real failure becomes invisible.
 */
const CASES = [
  { label: "Monaco's CancellationError", reason: monacoCancellation, want: true },
  { label: "WebKit's cancelled DOMException", reason: webkitCancellation, want: true },
  { label: "a plain object in the cancellation's shape", reason: () => ({ name: "Canceled", message: "Canceled" }), want: true },
  { label: "an app cancellation that marks itself", reason: () => Object.assign(new Error("the panel closed mid-request"), { isCancellation: true }), want: true },
  { label: "an Error whose message is the word alone", reason: () => new Error("Canceled"), want: false },
  { label: "a real failure", reason: () => new Error("Cannot read properties of undefined"), want: false },
  { label: "a request that ran out of deadline", reason: () => Object.assign(new Error("Request timed out after 20000ms"), { code: "TIMEOUT" }), want: false },
  { label: "an AbortError", reason: () => new DOMException("The operation was aborted.", "AbortError"), want: false },
  { label: "a named cancellation with no message", reason: () => ({ name: "Canceled" }), want: false },
  { label: "a string reason", reason: () => "Canceled", want: false },
  { label: "no reason at all", reason: () => undefined, want: false },
  { label: "a null reason", reason: () => null, want: false },
  { label: "a function reason", reason: () => () => undefined, want: false },
];

test("the rule takes the cancellation and nothing else", async () => {
  const { isCancellationReason } = await loadSubject();
  for (const testCase of CASES) {
    assert.equal(isCancellationReason(testCase.reason()), testCase.want, testCase.label);
  }
});

test("the gate marks a cancellation handled and leaves a real rejection alone", async () => {
  const { installCancellationGate } = await loadSubject();
  const target = fakeWindow();
  installCancellationGate(target);

  const cancelled = target.dispatch(monacoCancellation());
  assert.equal(cancelled.event.defaultPrevented, true, "the cancellation is the page's report to suppress");

  const failed = target.dispatch(new Error("the panel's read threw"));
  assert.equal(failed.event.defaultPrevented, false, "a real rejection stays the report's");
});

test("the gate cuts the chain, so a listener registered after it never sees a cancellation", async () => {
  const { installCancellationGate, CANCELLATION_GATE_SCRIPT } = await loadSubject();
  for (const install of ["module", "head script"]) {
    const target = fakeWindow();
    if (install === "module") installCancellationGate(target);
    else runHeadScript(CANCELLATION_GATE_SCRIPT, target);

    // The dev overlay's shape: a listener the app does not own, registered later.
    const seen = [];
    const late = (event) => seen.push({ name: event.reason?.name, message: event.reason?.message });
    target.dispatch(monacoCancellation(), [late]);
    assert.deepEqual(seen, [], `${install}: a cancellation must not reach a later listener`);

    target.dispatch(new Error("a read that really failed"), [late]);
    assert.deepEqual(seen, [{ name: "Error", message: "a read that really failed" }],
      `${install}: every other rejection is dispatched in full`);
  }
});

test("the gate is installed once, and its stop gives the reporting back", async () => {
  const { installCancellationGate } = await loadSubject();
  const target = fakeWindow();
  const stop = installCancellationGate(target);
  installCancellationGate(target);
  assert.equal(target.listeners.length, 1, "a second install adds no listener");

  stop();
  assert.equal(target.listeners.length, 0, "the stop takes the listener off");
  assert.equal(target.dispatch(monacoCancellation()).event.defaultPrevented, false,
    "with the gate off, the page reports the cancellation");

  installCancellationGate(target);
  assert.equal(target.dispatch(webkitCancellation()).event.defaultPrevented, true, "the gate can be installed again");
});

test("the gate defers to the head script, which shares the flag", async () => {
  const { installCancellationGate, CANCELLATION_GATE_SCRIPT } = await loadSubject();
  const target = fakeWindow();
  // The head script's own shape: the flag set, the listener attached by the script.
  runHeadScript(CANCELLATION_GATE_SCRIPT, target);
  installCancellationGate(target);
  assert.equal(target.listeners.length, 1, "the module install does not add a second listener");
  assert.equal(target.dispatch(monacoCancellation()).event.defaultPrevented, true);
});

/** Run the head script's text against a target, the way the document's head runs it. */
function runHeadScript(script, target) {
  new Function("window", script)(target);
}

test("the head script's rule is the module's rule, on every case", async () => {
  const { isCancellationReason, CANCELLATION_GATE_SCRIPT } = await loadSubject();
  // The payload here is a stub event, not a browser `Event`: this measures the rule the
  // script carries. The browser's real event, the app's real install, and the listener
  // order that decides what the dev overlay prints are measured in
  // `e2e/editor-view-state-cancel.mjs`, and the terminal's line by the dev-server run the
  // notes record.
  for (const testCase of CASES) {
    const scripted = fakeWindow();
    runHeadScript(CANCELLATION_GATE_SCRIPT, scripted);
    const { event } = scripted.dispatch(testCase.reason());
    assert.equal(event.defaultPrevented, testCase.want, `the head script agrees on: ${testCase.label}`);
    // The scripted rule must not be a copy that has drifted: the module's predicate is
    // asked of the same reason, in the same run.
    assert.equal(isCancellationReason(testCase.reason()), testCase.want, testCase.label);
  }
});

test("the head script installs once, with only window on the page", async () => {
  const { CANCELLATION_GATE_SCRIPT } = await loadSubject();
  // The page as a head script sees it: `window` and nothing the app has put there. No
  // event is dispatched — the rule over a reason is the test above, the real event is the
  // e2e's.
  const target = fakeWindow();
  runHeadScript(CANCELLATION_GATE_SCRIPT, target);
  runHeadScript(CANCELLATION_GATE_SCRIPT, target);
  assert.equal(target.listeners.length, 1, "a script that runs twice adds one listener");
  assert.equal(target.__piCancellationGate, true, "the flag is set, so the module's install defers");
});

test("the document's head carries the gate, so it precedes the dev overlay", async () => {
  const { CANCELLATION_GATE_SCRIPT } = await loadSubject();
  const layout = await readFile("app/layout.tsx", "utf8");
  assert.ok(
    layout.includes("CANCELLATION_GATE_SCRIPT"),
    "app/layout.tsx must install the gate in the head: Next's overlay listener comes from a deferred module script and ignores defaultPrevented",
  );
  const at = layout.indexOf("CANCELLATION_GATE_SCRIPT");
  const body = layout.indexOf("{children}");
  assert.ok(at > 0 && body > 0 && at < body, "the script is in the head, above the body");
  assert.ok(CANCELLATION_GATE_SCRIPT.includes("__piCancellationGate"), "the script shares the install flag with the module");
});

test("the editor installs the gate where Monaco is loaded", async () => {
  const source = await readFile("components/CodeEditor.tsx", "utf8");
  assert.ok(
    source.includes("installCancellationGate()"),
    "the editor module must install the gate with Monaco: a page that hosts the editor without the root layout still gets the rule",
  );
  const load = source.indexOf("function loadMonaco");
  const install = source.indexOf("installCancellationGate()");
  assert.ok(load > 0 && install > load, "the install sits in the Monaco load, beside the theme and the completion provider");
});
