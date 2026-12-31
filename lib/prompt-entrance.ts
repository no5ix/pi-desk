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
 * resolves, and `cancel()` answers the stop gesture (the send's abort path) by ending
 * the movement and resolving — the caller's own race decides what happens next, so a
 * stopped entrance never strands the awaiting dispatch.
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

export interface PromptEntranceHandle {
  /** Resolves when the movement is over (played, skipped for reduced motion, cancelled). */
  done: Promise<void>;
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
    return { done: Promise.resolve(), cancel: () => {} };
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
    return { done: Promise.resolve(), cancel: () => {} };
  }
  const settle = () => {
    animation.cancel();
    element.style.removeProperty("opacity");
    element.style.removeProperty("transform");
  };
  let settled = false;
  const done = animation.finished
    .then(() => { settled = true; settle(); })
    .catch(() => { if (!settled) settle(); });
  return {
    done,
    cancel: () => {
      if (settled) return;
      settled = true;
      settle();
    },
  };
}
