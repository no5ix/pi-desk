import { useRef } from "react";

/** True when both lists hold the same items in the same order. */
export function isSameList<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * The same list contents keep the same array reference.
 *
 * A list derived in the render body (grouping, filtering, mapping) is a new
 * array on every render, so an effect keyed on it runs after every render of
 * the component tree, and an effect that hands such a list to a parent's
 * `setState` hands over a new array each time: the parent renders, the child
 * renders, the effect fires again. That is React's "Maximum update depth
 * exceeded". Keying on this keeps the effect honest — it fires when the list
 * changes, which is what such an effect claims.
 */
export function useStableList<T>(items: readonly T[]): T[] {
  const stable = useRef<T[]>([]);
  if (!isSameList(stable.current, items)) stable.current = [...items];
  return stable.current;
}
