/**
 * The transcript's ride when the composer's band changes height.
 *
 * The composer floats over the conversation (`absolute`, in `.chat-composer-overlay`) and the
 * transcript's tail ends with a spacer of the band's live height, so every band change is a
 * change to the page: the Task Progress card, the Edited files card, an armed Send Later pill, a
 * steer row, a queued prompt, an image preview, a file chip, a pasted paragraph, the card opening
 * into its tall editor — each takes a band of pixels, and the text the reader is looking at is the
 * thing that reacts.
 *
 * The fix is one number, moved one place: the spacer's height, on a curve. The composer band is
 * anchored to the scrollport's bottom edge, so it grows *upward, over* the transcript; the space
 * the band needs opens **below** the reader's row and the scrollport is left alone. A reader at the
 * bottom of a session therefore keeps every pixel of the text they were reading — the band opens
 * over the space that the spacer already owns below it, and the bottom-most position of the
 * scrollport lands the tail's last line clear of the band and its fade.
 *
 * Compensating the scrollport by the spacer's delta (`scrollTop +=`, the shape this module shipped
 * with) does not keep the reader's text: at the tail it is arithmetically the same write as
 * `scrollTop = scrollHeight`, so the transcript slides up by the band's height on the gesture and
 * back down on its reversal, just in smaller steps. The one scrollport write left is the mount, where
 * the conversation opens at its tail and nothing is animating.
 *
 * The old shape wrote the spacer and snapped `scrollTop = scrollHeight` inside the ResizeObserver
 * callback, and three things came out of that:
 *  - a row that appears in ONE frame (the file chips, a band with no fold of its own) moves the
 *    conversation by its whole height in one frame — the pop the reader calls a jump;
 *  - reading `scrollHeight` straight after writing the spacer's height forces a synchronous layout
 *    of the whole transcript, once per animation frame, in a session with thousands of rows.
 *    Frames drop, the band lands before the transcript catches up, and the view arrives in two
 *    steps — worst in the longest conversations, which is what the reader reported;
 *  - the ride was decided by a 2px test, so one lagging frame put the view a few pixels off the
 *    tail, the follow dropped, and the hook's tail-follow snapped the remainder. Follow, drop,
 *    snap, repeat: jitter.
 *
 * So the spacer moves on a damped curve of its own, painted from `step.height`, with no scrollport
 * write and no layout read in the frame. A shrink of the curve is a *shortening* of the document, and
 * a `scrollTop` past the shorter document's maximum is clamped by the browser — that clamp is the
 * content moving, so the caller holds a shrink back until the viewport can take it
 * (`CHAT_COMPOSER_FOLLOW_TOLERANCE`) and releases it on the reader's own scroll.
 *
 * Exponential damping, not a keyframed tween, because the band retargets continuously: the composer
 * card animates its own height over `--dur-fold` and the observer reports it every frame, so the
 * target arrives as a stream. A curve that resumes from its current value follows that stream with
 * no jump, turns a one-frame presence toggle into a glide, never overshoots, and lands exactly —
 * the sum of the deltas is always the height it set out to reach.
 */

/** The damping constant, in ms. The app's fold is 240ms (`--dur-fold`) and the composer card's
 *  height rides it; 16ms closes 95% of a step in ~48ms, so a band that is animating is tracked
 *  closely while a band that lands in one frame is followed by several smaller, bounded moves. */
export const CHAT_COMPOSER_FOLLOW_TAU_MS = 16;
/** A frame counts as at most this long. A backgrounded tab, a breakpoint, or a 300ms layout stall
 *  is one huge `dt`, and an undamped catch-up is exactly the jump this module exists to remove. */
export const CHAT_COMPOSER_FOLLOW_MAX_FRAME_MS = 50;
/** The first frame after a retarget has no previous timestamp to measure from, so it is treated as
 *  one frame. The hard step cap below keeps even the first frame of a large one-frame change small. */
export const CHAT_COMPOSER_FOLLOW_FIRST_FRAME_MS = 16;
/** The most pixels one frame may move the view. Damping alone leaves a 300px band (the card opening
 *  into its tall editor, a Task Progress card with rows) arriving at 57% of the gap in the frames
 *  that follow a stall. A 22px cap spreads a large one-frame change across consecutive paints
 *  while keeping pace with the 220–240ms native fold; the damped curve still tracks
 *  the composer's own fold without overshooting. */
export const CHAT_COMPOSER_FOLLOW_MAX_STEP_PX = 22;
/** The least pixels a frame moves while a gap is open, and the distance at which the curve calls
 *  itself arrived. Plain exponential damping never finishes: a 700px band spends its fast phase in
 *  200ms and then creeps for half a second, one shrinking pixel at a time. A floor ends that tail
 *  linearly, and it is small enough that no frame of it is a jump. Heights are painted in whole
 *  pixels, so a sub-pixel remainder is only ever noise, and a curve that never declares itself done
 *  keeps a frame loop alive for nothing. */
export const CHAT_COMPOSER_FOLLOW_SNAP_PX = 2;
/** How far off the tail a viewport may sit and still be called "riding the tail", while a band
 *  change is moving it. Deliberately wider than the reader-facing `CHAT_SCROLL_TAIL_TOLERANCE`
 *  (8px): that one decides news the reader acts on (the scroll-to-latest disc), this one decides
 *  whether to keep compensation on for a ~200ms animation, and a dropped frame in a long session
 *  is several pixels. Losing the ride mid-animation is the jitter; keeping it one band too long
 *  moves the view by the height of one band, and the browser's own clamp caps that at the tail. */
export const CHAT_COMPOSER_FOLLOW_TOLERANCE = 24;
/** The pixels the tail's last line gets on top of the band's height, so the bottom-most position of
 *  the scrollport shows the end of the conversation *above* the band instead of underneath it. The
 *  band's own box does not cover all it paints: `.chat-composer-overlay::before` fades 32px of
 *  transcript into the band's top edge, and the card carries a shadow above that. The scrollport's
 *  `padding-bottom` (34px) is what clears one line of prose; the clearance is the room a reader asks
 *  for when they say "let me scroll down a little bit to see the bottom". It is a constant, so it
 *  cancels out of every band-change delta and moves nothing. */
export const CHAT_COMPOSER_SPACER_CLEARANCE_PX = 40;

export interface ComposerSpacerStep {
  /** The whole-pixel height to paint on the spacer (and on `--chat-composer-inset`). */
  height: number;
  /** The pixels the spacer grew (or shrank) by this frame — `height` minus what was painted last.
   *  Reported, never written to the scrollport: a band change moves the transcript by nothing, and
   *  the number is what a shrink's clamp check measures against. */
  delta: number;
  /** True when the curve is on its target: no further frame is needed. */
  done: boolean;
}

export interface ComposerSpacerFollow {
  /** Report the band's measured height. Returns true when that leaves work to do, so the caller
   *  only needs a frame loop when it is true. The curve keeps its current value: a retarget mid
   *  animation resumes from where it is, which is what makes a stream of measures smooth. */
  measure(height: number): boolean;
  /** Advance the curve to `nowMs` (a `performance.now()` timestamp) and return what to paint. */
  step(nowMs: number): ComposerSpacerStep;
  /** Adopt a height with no animation — the first measure of a session, and nothing else. */
  adopt(height: number): void;
  /** The height last painted. */
  readonly height: number;
  /** The height the curve is travelling to. */
  readonly target: number;
}

export interface ComposerSpacerFollowOptions {
  tauMs?: number;
  maxFrameMs?: number;
  firstFrameMs?: number;
  maxStepPx?: number;
  snapPx?: number;
  /** `prefers-reduced-motion: reduce` — the curve collapses to the target at once, and the
   *  transcript keeps the instant move it had before. */
  reducedMotion?: boolean;
}

/** The engine's reduced-motion switch. Called once per conversation, not per frame. */
export function prefersComposerSpacerMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function createComposerSpacerFollow(
  options: ComposerSpacerFollowOptions = {},
): ComposerSpacerFollow {
  const tauMs = options.tauMs ?? CHAT_COMPOSER_FOLLOW_TAU_MS;
  const maxFrameMs = options.maxFrameMs ?? CHAT_COMPOSER_FOLLOW_MAX_FRAME_MS;
  const firstFrameMs = options.firstFrameMs ?? CHAT_COMPOSER_FOLLOW_FIRST_FRAME_MS;
  const maxStepPx = options.maxStepPx ?? CHAT_COMPOSER_FOLLOW_MAX_STEP_PX;
  const snapPx = options.snapPx ?? CHAT_COMPOSER_FOLLOW_SNAP_PX;
  const reducedMotion = options.reducedMotion ?? false;

  // `shown` is the float the curve is on; `painted` is the whole pixel last handed to the caller,
  // and the delta is derived from it so the spacer and the scrollport can never disagree by a
  // pixel from independent rounding.
  let shown = 0;
  let painted = 0;
  let target = 0;
  let lastMs: number | null = null;

  return {
    measure(height) {
      target = Number.isFinite(height) && height > 0 ? height : 0;
      return Math.abs(target - shown) > snapPx;
    },
    step(nowMs) {
      if (reducedMotion || tauMs <= 0) {
        shown = target;
      } else {
        const elapsed = lastMs === null
          ? firstFrameMs
          : Math.min(Math.max(nowMs - lastMs, 0), maxFrameMs);
        lastMs = nowMs;
        const gap = target - shown;
        const damped = gap * (1 - Math.exp(-elapsed / tauMs));
        // The cap and the floor are both clamped by the gap, so the curve only ever approaches and
        // lands on the target exactly: a big band is a short linear ramp, a small one is the curve,
        // and the shrinking end of the curve is lifted to the floor so it finishes.
        const magnitude = Math.abs(gap);
        const speed = Math.max(Math.min(Math.abs(damped), maxStepPx), Math.min(magnitude, snapPx));
        const next = shown + Math.sign(gap) * Math.min(speed, magnitude);
        shown = Math.abs(target - next) <= snapPx ? target : next;
      }
      const height = Math.round(shown);
      const delta = height - painted;
      painted = height;
      return { height, delta, done: shown === target };
    },
    adopt(height) {
      shown = Number.isFinite(height) && height > 0 ? height : 0;
      target = shown;
      painted = Math.round(shown);
      lastMs = null;
    },
    get height() {
      return painted;
    },
    get target() {
      return target;
    },
  };
}

/** The scrollport's metrics, read **once per band change** and never inside the frame loop.
 *  A ResizeObserver callback runs after the frame's layout and before its paint, so a read taken
 *  there is the layout the browser already did; the same read taken after a style write is a
 *  forced reflow of the whole transcript, once per animation frame of every band change. */
export interface ComposerScrollWindow {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export type ComposerSpacerShrinkRule =
  /** The view sits far enough above the bottom that the shorter document leaves it exactly where
   *  it is. Nothing moves, and the band's space simply stops existing below the viewport. */
  | "free"
  /** The view is at (or within a frame's lag of) the tail. The browser clamps `scrollTop` by
   *  the pixels the spacer lost — the band's whole shrink for a big step, the step itself for the
   *  first frames of a fold's animation — and a clamped `scrollTop` is the content sliding
   *  **down**: the report "expand a panel at the bottom, then collapse it, and the conversation
   *  content moves down", and "…moves down slightly" when only the fold's first small steps landed.
   *  So every shrink here is held: the reader's text keeps its pixels, the space the band gave up
   *  sits below the viewport, and the release waits for the reader's own scroll up — the one hand
   *  move that cannot be a surprise. */
  | "clamped-at-tail"
  /** The view sits between the two, so the clamp moves it by **less** than the band shrank: the
   *  reader's text slides by a slice of the band with nothing to account for the rest. Held like
   *  the tail, until the reader's own scroll carries them out of the window. */
  | "partial-clamp";

/** Which window a shrink of `from -> to` lands in.
 *
 *  The tail is decided **first**, and by position alone: a view at the bottom clamps by whatever
 *  the spacer lost, a step of any size included. The rule this replaced opened a
 *  `shrink <= tolerance` escape first, and at the tail that escape is the residual report — a
 *  fold animates over ~220ms, its first ResizeObserver frames report a handful of pixels, those
 *  painted as "free" and clamped the view by the step, and the reader met the conversation slide
 *  down **slightly** before the hold began. A view far above the bottom is the other extreme: the
 *  shorter document clamps nothing there and the shrink paints outright, so the release of a
 *  gesture made away from the tail is never a late jump. */
export function classifyComposerSpacerShrink(
  window: ComposerScrollWindow,
  from: number,
  to: number,
  tolerancePx: number = CHAT_COMPOSER_FOLLOW_TOLERANCE,
): ComposerSpacerShrinkRule {
  const shrink = Math.max(0, from - to);
  const maxTop = window.scrollHeight - window.clientHeight;
  // At (or within a frame's lag of) the bottom, any shrink clamps the view by its own pixels.
  if (window.scrollTop >= maxTop - tolerancePx) return "clamped-at-tail";
  // Far enough above the bottom that the shorter document leaves the text exactly where it is.
  if (window.scrollTop <= maxTop - shrink + tolerancePx) return "free";
  return "partial-clamp";
}

/** How long a held shrink waits for the reader's own scroll before it lands on its own.
 *  The release the reader causes is the good one — their hand moves the view. A shrink held past
 *  this is a spacer that no longer matches the band, and that stale number is the report: a dead
 *  gap under the tail's last line and an overlay floating where the band used to be. The window is
 *  longer than the band's own fold (220–240ms) plus the curve's tail, so a shrink held across a
 *  quick reverse — a collapse straight after an open — is still held. */
export const CHAT_COMPOSER_SHRINK_RELEASE_MS = 480;

export type ComposerSpacerPlan =
  /** The band grew: the space opens below the viewport, so the move is always free. */
  | { kind: "grow"; target: number }
  /** The band shrank and the viewport sits far enough above the bottom (`free`) that the
   *  shorter document leaves the reader's text exactly where it is: paint now, nothing clamps. */
  | { kind: "shrink"; target: number }
  /** The band shrank into the partial window: keep the spacer at the height it paints and wait
   *  for the reader's scroll, bounded by `CHAT_COMPOSER_SHRINK_RELEASE_MS`. */
  | { kind: "defer"; pending: number };

/** The one decision the spacer effect makes per band change: paint now, or hold.
 *
 *  A tail-attached reader may shrink immediately and follow the browser's new maximum. Detached
 *  readers retain the clamp-protection rule. `deferred` is the pending target from a held shrink
 *  (`-1` for none); a band that keeps collapsing during a hold takes the smallest height it has
 *  reported, so a mid-hold frame cannot reopen space the band has already given up. */
export function planComposerSpacer(args: {
  /** The spacer height the band's live height asks for, clearance included. */
  height: number;
  /** The spacer height the curve is painted at now. */
  painted: number;
  deferred: number;
  window: ComposerScrollWindow;
  /** A tail-attached reader follows the new maximum when the spacer shrinks. */
  allowTailShrink?: boolean;
  tolerancePx?: number;
}): ComposerSpacerPlan {
  if (args.height >= args.painted) return { kind: "grow", target: args.height };
  const pending = args.deferred < 0 ? args.height : Math.min(args.deferred, args.height);
  // A reader following the tail wants the spacer to track the composer's actual height. The
  // browser may clamp scrollTop as it shrinks; the transcript ResizeObserver then reattaches the
  // tail before paint. Detached readers keep the original hold-to-protect-reading-position rule.
  if (args.allowTailShrink) return { kind: "shrink", target: pending };
  const rule = classifyComposerSpacerShrink(args.window, args.painted, pending, args.tolerancePx);
  // Both clamp windows are held: at the tail the clamp slides the whole transcript down by the
  // band's shrink, and a slice above the tail slides a slice of the text with nothing to show for
  // the rest. Only a shrink that clamps nothing paints.
  if (rule === "partial-clamp" || rule === "clamped-at-tail") return { kind: "defer", pending };
  return { kind: "shrink", target: pending };
}
