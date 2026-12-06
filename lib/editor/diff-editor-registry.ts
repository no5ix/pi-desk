/**
 * A count of the live Monaco **diff editors**, for the Resource dashboard.
 *
 * Monaco's own registry reports text models, and it has no way to say which of them belong to a
 * diff widget — a `IStandaloneDiffEditor` owns an original and a modified model, and they arrive in
 * `monaco.editor.getModels()` as two anonymous documents. So the one fact the dashboard can report
 * honestly is the number of diff widgets the page has created and not disposed, and that is what
 * this registry keeps.
 *
 * It is deliberately a **triple of counters**, not a set of editors: a registry that holds a
 * reference to a widget is a registry that keeps the widget, its two models, their view-models and
 * their text alive — which is the exact leak the editor model registry exists to prevent. The
 * release callback is idempotent, because a React cleanup can run more than once across a Strict
 * Mode mount, and a double release must not take a live editor's count with it.
 */

export interface DiffEditorStats {
  /** Widgets created and not disposed: the number of diff views open in this page right now. */
  live: number;
  /** Widgets created since the page loaded. */
  created: number;
  /** Widgets disposed since the page loaded. `created - disposed` is `live`. */
  disposed: number;
}

interface DiffEditorRegistry extends DiffEditorStats {
  token: number;
}

const REGISTRY_KEY = Symbol.for("pi-desk:diff-editor-count");

function registry(): DiffEditorRegistry {
  const host = globalThis as typeof globalThis & { [REGISTRY_KEY]?: DiffEditorRegistry };
  const existing = host[REGISTRY_KEY];
  if (existing) return existing;
  const created: DiffEditorRegistry = { live: 0, created: 0, disposed: 0, token: 0 };
  Object.defineProperty(host, REGISTRY_KEY, { value: created, configurable: true, writable: true });
  return created;
}

/**
 * Report a diff widget as created. Returns the release, which counts the disposal exactly once —
 * call it from the effect's cleanup, next to `editor.dispose()`.
 */
export function registerDiffEditor(): () => void {
  const current = registry();
  const token = (current.token += 1);
  current.created += 1;
  current.live += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A release for a token this page never issued (a hot reload of this module) counts nothing.
    if (token <= 0) return;
    current.disposed += 1;
    current.live = Math.max(0, current.live - 1);
  };
}

/** The counters. Cheap: it reads three numbers, so a dashboard may call it on its own cadence. */
export function diffEditorStats(): DiffEditorStats {
  const current = registry();
  return { live: current.live, created: current.created, disposed: current.disposed };
}
