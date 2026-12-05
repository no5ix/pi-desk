/**
 * Monaco's worker environment, set up once per page.
 *
 * Monaco asks for a worker through the page-global `MonacoEnvironment`. Whoever
 * loads Monaco has to answer that ask, because the fallback is not "no worker":
 * Monaco's worker manager runs the service **on the main thread**. For a plain
 * editor that is a busier tab; for the diff editor the text-diff algorithm *is*
 * that service. Measured on `app/native-theme.css` (795 KB, 24,050 lines) with
 * 8,017 of its lines changed: the diff editor's first paint is 47ms with the
 * worker and 362ms without it, and the main thread eats a 368ms long task. A
 * one-line change in the same file is ~50ms either way — Monaco trims the common
 * prefix and suffix — so this is the case that separates the two, and a Diff tab
 * opened before any `Edit` tab is the case that hits it: no other loader has
 * defined the global, so the diff loader has to.
 *
 * So both entry points that load Monaco — the `Edit` panel (`CodeEditor.tsx`)
 * and the `Diff` panel (`MonacoDiffView.tsx`) — call `ensureMonacoWorkerEnvironment()`
 * before importing the core. One implementation, because the first caller wins
 * the global: a loader that never defines it is the one that pays in freezes.
 *
 * Workers: `new Worker(new URL("./relative.js", import.meta.url))` is the form
 * both bundlers here emit a worker asset for — Turbopack (`next dev`) and
 * webpack (`next build --webpack`). The specifier is relative on purpose and
 * names the file exactly: `new URL` with a *module* specifier is not something
 * Turbopack or webpack turns into an asset, and a `.ts` sibling is not what a
 * `.js` request resolves to (the asset is emitted as JavaScript, so the request
 * never reaches the TypeScript loader). This file sits beside `editor-worker.js`
 * for that reason — the rule is load-bearing, and the file cannot move away
 * from it. Anything unresolved here is a build warning and an editor, or a
 * diff, on the main thread.
 */

/**
 * A worker that answers nothing. Monaco requires a Worker object; a language
 * feature that talks to it will simply never get an answer, which is the
 * intended state here: no language server, no semantic features. Throwing from
 * `getWorker` is what breaks the editor — Monaco's worker manager lets the error
 * out of the completion path, and the completion list never opens.
 *
 * It is only ever handed to the *language* labels. `editorWorkerService` — the
 * one that computes the diff — must never get this stub: measured, a silent
 * worker for that label makes the diff computation never answer, and the pane
 * renders both sides with no changes painted.
 */
let silentWorkerUrl: string | null = null;
export function silentWorker(): Worker {
  if (silentWorkerUrl === null) {
    const source = "self.onmessage = () => {};";
    silentWorkerUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  }
  return new Worker(silentWorkerUrl);
}

/**
 * Define `MonacoEnvironment` if no loader has defined it yet. Idempotent, and
 * it never replaces an environment another component installed first.
 */
export function ensureMonacoWorkerEnvironment(): void {
  const globalScope = globalThis as typeof globalThis & { MonacoEnvironment?: unknown };
  if (globalScope.MonacoEnvironment) return;
  globalScope.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      // Only the editor worker is asked for: text operations (folding, the word
      // inspector, multi-cursor) and the diff algorithm run there. The language
      // workers are not — the plan is no language server, and the completion the
      // panel offers is the document's words — so those labels get the stub.
      if (label !== "editorWorkerService") return silentWorker();
      try {
        return new Worker(
          new URL("./editor-worker.js", import.meta.url),
          { type: "module" },
        );
      } catch {
        // A build that cannot emit the chunk must not take the editor down.
        return silentWorker();
      }
    },
  };
}
