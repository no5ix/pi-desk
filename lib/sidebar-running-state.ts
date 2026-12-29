/**
 * Keep the sidebar's running-session snapshot referentially stable when the runtime
 * republishes the same membership (for example after reconnect/snapshot refresh).
 * The session tree is comparatively expensive to rebuild, so a new Set for an
 * unchanged snapshot needlessly rerenders the entire sidebar during active runs.
 */
export function reconcileRunningSessionIds(current: Set<string>, incoming: Iterable<string>): Set<string> {
  const next = new Set(incoming);
  if (current.size === next.size && [...next].every((id) => current.has(id))) return current;
  return next;
}
