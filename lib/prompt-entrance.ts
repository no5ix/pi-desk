import { prefersReducedMotion } from "./composer-textarea-height.ts";
/**
 * The prompt's entrance into the conversation.
 *
 * The submitted prompt must VISIBLY move from the composer area into its row in the
 * transcript, and the prompt must not be dispatched to the session before that movement
 * finishes. One element carries the movement: the row itself (a single WAAPI transform,
 * `fill: "backwards"` so its first frame is painted before the animation is registered
 * — the browser never paints the row's base style in between, and a clone element is
 * never painted over the row, which is what made the prompt read as two copies).
 *
 * The returned promise is the dispatch gate: the caller sends the prompt only when it
 * resolves with an outcome that ENDED THE MOVEMENT FOR REAL — "completed" (the animation
 * ran to its end) or "skipped" (reduced motion, the explicit accessibility completion).
 * A movement that was interrupted answers "cancelled" and one that never started answers
 * "failed"; those outcomes release nothing, they hand the decision to the caller (replay
 * once for a live submission, fail the gate for a row that left the page), so a
 * cancelled entrance can never be mistaken for a finished animation.
 *
 * The committed-row registry is the same handshake in the other direction: a submission
 * is not "mountable" because some state named it — the real optimistic row registers its
 * element from a React ref callback, which fires only once the row's DOM node is in the
 * committed document. The entrance plays when that registration lands (immediately if the
 * row committed before the gate was armed), never against a row the renderer promised.
 */
export const PROMPT_ENTRANCE_MS = 420;
export const PROMPT_ENTRANCE_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
export interface PromptEntranceRect {
  top: number;
  left: number;
  width: number;
  height: number;
}
/**
 * Pure geometry: the row starts at the composer's centre and travels to its own
 * resting position. Returned as the [from, to] keyframes the WAAPI play receives.
 * A zero-area row (an unmounted list, a hidden panel) animates nothing: null.
 */
export function promptEntranceKeyframes(
  row: PromptEntranceRect,
  composer: PromptEntranceRect,
): [{ transform: string; opacity: string }, { transform: string; opacity: string }] | null {
  if (row.width <= 0 || row.height <= 0) return null;
  const dx = (composer.left + composer.width / 2) - (row.left + row.width / 2);
  const dy = (composer.top + composer.height / 2) - (row.top + row.height / 2);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  return [
    { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`, opacity: "0" },
    { transform: "translate(0px, 0px)", opacity: "1" },
  ];
}
/**
 * How one entrance movement ended. Only the first two release the dispatch gate:
 * - "completed": the animation ran to its end — the movement the reader was promised.
 * - "skipped": reduced motion (an explicit accessibility completion) or a degenerate
 *   zero-area box; an intentional immediate completion, never an interrupted animation.
 * - "cancelled": the movement was interrupted — an unmount, a stop, the app's own
 *   cancel, or a cancel from outside the app. NOT a completion; the caller replays it
 *   for a live submission or fails the gate for a row that left the page.
 * - "failed": the animation could not be created at all.
 */
export type PromptEntranceOutcome = "completed" | "skipped" | "cancelled" | "failed";
export interface PromptEntranceHandle {
  /** Resolves with how the movement ended. It never rejects. */
  done: Promise<PromptEntranceOutcome>;
  /** Ends the movement early. The prompt's delivery is the caller's decision, not this module's. */
  cancel: () => void;
}
/**
 * Plays the entrance on `element`. `fill: "backwards"` installs the from-frame in the
 * same JS task that starts the animation, so there is no paint at the resting style
 * first; the animation is cancelled when it finishes so no fill mode outlives it and
 * the row's own style owns the layout afterwards.
 */
export function playPromptEntrance(
  element: HTMLElement,
  row: PromptEntranceRect,
  composer: PromptEntranceRect,
  options: { reducedMotion?: () => boolean } = {},
): PromptEntranceHandle {
  const reduced = options.reducedMotion ?? prefersReducedMotion;
  const keyframes = promptEntranceKeyframes(row, composer);
  if (reduced() || !keyframes || typeof element.animate !== "function") {
    // Reduced motion is an explicit completion path (the accessibility contract), not
    // an interrupted animation: it resolves "skipped", which releases the gate by rule.
    return { done: Promise.resolve(reduced() || !keyframes ? "skipped" : "failed"), cancel: () => {} };
  }
  // The first frame is applied before the animation is registered, in one JS task.
  element.style.opacity = "0";
  element.style.transform = keyframes[0].transform;
  let animation: Animation;
  try {
    animation = element.animate(keyframes, {
      duration: PROMPT_ENTRANCE_MS,
      easing: PROMPT_ENTRANCE_EASING,
      fill: "backwards",
    });
  } catch {
    element.style.removeProperty("opacity");
    element.style.removeProperty("transform");
    return { done: Promise.resolve("failed"), cancel: () => {} };
  }
  const settle = () => {
    animation.cancel();
    element.style.removeProperty("opacity");
    element.style.removeProperty("transform");
  };
  let outcome: PromptEntranceOutcome | null = null;
  let resolveOutcome!: (outcome: PromptEntranceOutcome) => void;
  const done = new Promise<PromptEntranceOutcome>((resolve) => { resolveOutcome = resolve; });
  const answer = (value: PromptEntranceOutcome) => {
    if (outcome !== null) return;
    outcome = value;
    settle();
    resolveOutcome(value);
  };
  animation.finished
    .then(() => answer("completed"))
    // The finished promise rejects when the animation is cancelled — by us (cancel())
    // or by anyone else (a devtools/dev overlay cancel is the case the review named).
    // That rejection is an interrupted movement, never a completion.
    .catch(() => answer("cancelled"));
  return {
    done,
    cancel: () => answer("cancelled"),
  };
}
/**
 * The committed-row registry: key → the real DOM element. `registerPromptEntranceRow` is
 * called from the row's ref callback, which React fires when the element is attached to
 * (and detached from) the committed document — the only signal that "the optimistic row
 * exists". Listeners are the armed entrance gates; a gate plays the moment its row
 * registers, and hears about a removal one microtask later (React's development-mode
 * ref re-attachment cycle repopulates the map in the same commit, so a StrictMode
 * detach/attach pair is not a removal).
 */
type PromptEntranceRowListener = (key: string, element: HTMLElement | null) => void;
const promptEntranceRows = new Map<string, HTMLElement>();
const promptEntranceRowListeners = new Set<PromptEntranceRowListener>();
export function registerPromptEntranceRow(key: string | undefined | null, element: HTMLElement | null): void {
  if (!key) return;
  if (element) {
    promptEntranceRows.set(key, element);
  } else if (promptEntranceRows.get(key) === element || element === null) {
    promptEntranceRows.delete(key);
  }
  const current = element ?? promptEntranceRows.get(key) ?? null;
  for (const listener of [...promptEntranceRowListeners]) listener(key, current);
}
export function getPromptEntranceRow(key: string): HTMLElement | null {
  return promptEntranceRows.get(key) ?? null;
}
export function subscribePromptEntranceRow(listener: PromptEntranceRowListener): () => void {
  promptEntranceRowListeners.add(listener);
  return () => { promptEntranceRowListeners.delete(listener); };
}
