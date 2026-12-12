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
