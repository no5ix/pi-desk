/**
 * The image preview's wheel-gesture decision, as one pure function.
 *
 * `wheel-gestures` recognizes the physical trackpad gesture and its inertial
 * (momentum) phase: a stream of wheel events is one gesture, its decaying tail
 * is momentum of that same gesture, and a strong new delta during momentum is
 * reported as `isMomentumCancel` plus a fresh `isStart` — a new physical
 * gesture. This module turns that published state into the preview's rule:
 *
 *  - one navigation per physical gesture (the `fired` record),
 *  - momentum of the current gesture never navigates again,
 *  - a momentum-cancel boundary is the end of the old gesture, not a swipe,
 *  - a gesture that ends without ever crossing the threshold (a slow, short
 *    flick; a single mouse-wheel notch) navigates on its `isEnding` publish,
 *  - a vertical-dominated stream navigates nothing.
 *
 * It is kept free of React and of the wheel-gestures import so the rule can be
 * driven in tests by the real recognizer; the component owns the queue and the
 * transition lifecycle around it.
 */

/** The gesture record the preview keeps in a ref: has this gesture navigated? */
export interface WheelGestureRecord {
  fired: boolean;
}

/** The part of `WheelEventState` this rule reads. */
export interface WheelGestureStateLike {
  isStart: boolean;
  isMomentum: boolean;
  isEnding: boolean;
  isMomentumCancel: boolean;
  axisMovement: readonly number[];
}

export const WHEEL_STEP_PX = 24;

/**
 * Decide the navigation (if any) for one published gesture state.
 *
 * Returns the record the caller must store for the next event and the
 * direction to turn, `null` when this event turns nothing.
 */
export function resolveWheelGestureStep(
  state: WheelGestureStateLike,
  gesture: WheelGestureRecord,
  stepPx: number = WHEEL_STEP_PX,
): { gesture: WheelGestureRecord; direction: -1 | 1 | null } {
  // A fresh physical gesture (isStart), or the momentum-cancel boundary of a
  // new one starting over the previous gesture's inertia, opens a new record.
  const fresh: WheelGestureRecord =
    state.isStart || state.isMomentumCancel ? { fired: false } : gesture;

  const [movementX = 0, movementY = 0] = state.axisMovement;
  const direction =
    !fresh.fired
    && Math.abs(movementX) >= stepPx
    && Math.abs(movementX) > Math.abs(movementY)
    // The momentum-cancel event closes the old gesture; it is not a new swipe.
    && !state.isMomentumCancel
    // Turn at the first recognition of momentum, on a strong first physical
    // event, or at the gesture's end when it never reached momentum.
    && (state.isStart || state.isMomentum || state.isEnding)
      ? (movementX > 0 ? 1 : -1)
      : null;

  const next = direction === null ? fresh : { fired: true };

  return {
    // The gesture is over; the next one starts from a clean record.
    gesture: state.isEnding ? { fired: false } : next,
    direction,
  };
}
