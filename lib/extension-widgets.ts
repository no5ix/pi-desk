import type { ExtensionWidgetItem } from "@/lib/types";

export function updateExtensionWidgets(
  widgets: ExtensionWidgetItem[],
  key: string,
  lines: string[] | undefined,
  placement: ExtensionWidgetItem["placement"] = "aboveEditor",
): ExtensionWidgetItem[] {
  const existingIndex = widgets.findIndex((widget) => widget.key === key);

  if (lines === undefined) {
    // Removing a widget that is already absent is a true no-op. Returning the
    // same reference lets React skip the state update entirely.
    if (existingIndex === -1) return widgets;
    return widgets.filter((widget) => widget.key !== key);
  }

  if (existingIndex === -1) return [...widgets, { key, lines, placement }];

  const existing = widgets[existingIndex];
  // Extensions may republish the same widget on every render/update cycle,
  // often with a freshly allocated but value-identical lines array. Preserve
  // the state reference in that case so the event cannot cause a React update
  // loop (or needless rerenders) by repeatedly setting identical widget data.
  const sameLines = existing.lines.length === lines.length
    && existing.lines.every((line, index) => line === lines[index]);
  if (sameLines && existing.placement === placement) return widgets;

  const updatedWidget = { key, lines, placement };
  return widgets.map((widget, index) => index === existingIndex ? updatedWidget : widget);
}

/**
 * Merge a state-read's widget list over the page's live one, by the server's stamps.
 *
 * A state read is a snapshot taken at an unknown moment; a setWidget event that landed
 * after it is newer, and wholesale `setExtensionWidgets(state.extensionWidgets)` of that
 * snapshot paints the older lines back over the live frame - the lost update. The server
 * stamps every widget with a per-key generation (the same number rides the setWidget
 * event, the clear, and the state read), and the client records the newest generation it
 * has applied per key:
 *
 * - a snapshot key at or below the applied generation is stale: the live row is kept;
 * - a snapshot key above it is newer: the snapshot row wins, and its generation is
 *   recorded, so a later replay of the older event is refused by the event guard.
 *
 * No stamps (an older server) means the old wholesale replacement, unchanged.
 */
export function mergeSnapshotWidgets(
  current: ExtensionWidgetItem[],
  incoming: ExtensionWidgetItem[],
  generations: Record<string, number> | undefined | null,
  applied: Map<string, number>,
): ExtensionWidgetItem[] {
  if (!generations) return incoming;
  const staleKeys = new Set<string>();
  for (const widget of incoming) {
    const snapshotGen = generations[widget.key] ?? 0;
    const appliedGen = applied.get(widget.key);
    if (appliedGen !== undefined && appliedGen >= snapshotGen
      && current.some((item) => item.key === widget.key)) {
      staleKeys.add(widget.key);
    } else if (appliedGen === undefined || snapshotGen > appliedGen) {
      applied.set(widget.key, snapshotGen);
    }
  }
  if (staleKeys.size === 0) {
    // Nothing lost to the snapshot; the wholesale list is right unless the page learned a
    // widget after the read (its key is in `current` and not in the snapshot).
    const snapshotKeys = new Set(incoming.map((widget) => widget.key));
    const extras = current.filter((item) => !snapshotKeys.has(item.key));
    if (extras.length === 0) return incoming;
    return [...incoming, ...extras];
  }
  const snapshotKeys = new Set(incoming.map((widget) => widget.key));
  const merged = incoming.map((widget) =>
    staleKeys.has(widget.key)
      ? current.find((item) => item.key === widget.key) ?? widget
      : widget,
  );
  for (const item of current) {
    if (!snapshotKeys.has(item.key)) merged.push(item);
  }
  return merged;
}
