/**
 * The press a phone's keyboard swallows, kept as a plain event sequence.
 *
 * On iOS Safari a tap on a control next to a focused composer is often consumed
 * by the keyboard's dismissal: the finger's press blurs the field, the keyboard
 * starts closing, and the synthesized `click` never reaches the button — the
 * report "I clicked Cancel and it didn't respond". The pointer's lift is the
 * reliable half: a touch pointer is captured to the element that took the press,
 * so `pointerup` lands on the button whatever the layout does under the finger.
 *
 * So a **touch** press acts at the lift, and the synthesized `click` of that same
 * tap is swallowed page-wide while the activation is fresh. It must be
 * page-wide, not per-button: the activation's commit remounts the row (opening
 * an edit mounts "Cancel" at the tap's spot), and the tap's own click then
 * re-hit-tests onto a control the finger never pressed — the tap on
 * "Edit from here" cancelling itself on the freshly mounted "Cancel" was
 * measured in `e2e/edit-composer-row.mjs`. Beyond the window every click acts:
 * the tap's own click lands within tens of milliseconds of the lift, never late.
 *
 * Mouse and keyboard keep the browser's own click. A press the browser hands to
 * a scroll (`pointercancel`) acts on nothing; a press whose finger slid past the
 * slop leaves the decision to the browser's own click.
 *
 * The DOM wiring is `hooks/useTouchPress.ts`; the sequences are pinned by
 * `lib/touch-press.test.mjs`.
 */

export const TOUCH_PRESS_SLOP_PX = 12;

/**
 * After a touch press acts, the browser's synthesized click of that same tap
 * re-hit-tests the page: the activation's commit (the row opened its composer,
 * a new button mounted) is already in place, and the click lands on a control
 * the finger never pressed — the tap on "Edit from here" cancels itself on the
 * freshly mounted "Cancel". Every control wired with this press swallows its
 * own click while a touch activation is fresh, so the click belongs to the
 * press that already acted, never to a neighbour.
 */
export const TOUCH_ACTIVATION_CLICK_MS = 700;
let lastActivationAt = Number.NEGATIVE_INFINITY;

export type TouchPress = {
  /** idle: nothing in flight. press: the finger is down. armed: the lift acted and owes the click one suppression. */
  phase: "idle" | "press" | "armed";
  x: number;
  y: number;
  /** the browser handed this press to a scroll; its lift acts on nothing. */
  cancelled: boolean;
};

export type TouchPressOutcome = "fire" | "suppress" | "ignore";

export function createTouchPress(): TouchPress {
  return { phase: "idle", x: 0, y: 0, cancelled: false };
}

/** A touch went down. A fresh press clears any suppression the last lift left. */
export function touchPressDown(_press: TouchPress, x: number, y: number): TouchPress {
  return { phase: "press", x, y, cancelled: false };
}

/** The touch lifted. Inside the slop of a press the browser did not cancel, this is the activation. */
export function touchPressUp(
  press: TouchPress,
  x: number,
  y: number,
  slopPx: number = TOUCH_PRESS_SLOP_PX,
): { press: TouchPress; outcome: TouchPressOutcome } {
  if (press.phase !== "press" || press.cancelled) {
    return { press: createTouchPress(), outcome: "ignore" };
  }
  if (Math.abs(x - press.x) > slopPx || Math.abs(y - press.y) > slopPx) {
    return { press: createTouchPress(), outcome: "ignore" };
  }
  return { press: { phase: "armed", x: press.x, y: press.y, cancelled: false }, outcome: "fire" };
}

/** The browser took the press for a scroll: its lift must act on nothing. */
export function touchPressCancel(press: TouchPress): TouchPress {
  return press.phase === "press" ? { ...press, cancelled: true } : press;
}

/** Record that a touch press's lift acted, so that tap's own click is swallowed wherever it lands. */
export function noteTouchActivation(now: number): void {
  lastActivationAt = now;
}

/** True for a click that can only be the synthesized click of a touch press that already acted. */
export function isClickOfFreshTouchActivation(now: number): boolean {
  return now - lastActivationAt < TOUCH_ACTIVATION_CLICK_MS;
}

/** Test seam: the activation window is page-wide, so a sequence must be able to start clean. */
export function resetTouchActivation(): void {
  lastActivationAt = Number.NEGATIVE_INFINITY;
}
