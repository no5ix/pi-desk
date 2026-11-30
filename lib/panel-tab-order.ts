// Keep an explicit right-panel order without losing tabs opened after the last move.
export function orderPanelTabs<T extends { id: string }>(tabs: T[], order: string[]): T[] {
  if (!order.length) return tabs;
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const ordered: T[] = [];
  for (const id of order) {
    const tab = byId.get(id);
    if (tab) {
      ordered.push(tab);
      byId.delete(id);
    }
  }
  return [...ordered, ...byId.values()];
}

/**
 * A tab the user cannot move: the Git view.
 *
 * The Git row is not a document. The app opens it and closes it — the header's
 * tab is the view's own on/off — so a place in a row the user arranges is a place
 * the app overwrites the next time the view opens. A pinned tab is therefore not a
 * tab to drag **and** not a slot to drop into: a drop beside it would record an
 * order that cannot survive.
 */
export function isPinnedPanelTabId(id: string, pinned: Set<string> | undefined): boolean {
  return pinned?.has(id) === true;
}

export function movePanelTab(
  ids: string[],
  source: string,
  target: string,
  after: boolean,
  pinned?: Set<string>,
): string[] {
  if (source === target || !ids.includes(source) || !ids.includes(target)) return ids;
  // Refuse the move, and keep the array the caller passed: an order that did not
  // happen must not look like an order that did, or the shell writes it to its
  // record and the strip re-arranges itself under the reader's cursor.
  if (isPinnedPanelTabId(source, pinned) || isPinnedPanelTabId(target, pinned)) return ids;
  const result = ids.filter((id) => id !== source);
  result.splice(result.indexOf(target) + (after ? 1 : 0), 0, source);
  return result;
}
