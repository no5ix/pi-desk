/**
 * The panel's editor groups — the state behind a split editor.
 *
 * A group is a tab strip with its own active tab. Two groups side by side is the
 * app's whole layout (the panel is a column beside the chat, and three columns of
 * code is a wide screen the app does not have). Everything that decides where a
 * tab lives, which tab a group shows, and what happens when a group goes away is
 * here, as plain functions over plain data, because the failures are state
 * failures and they are worth pinning:
 *
 *  - a tab in two groups at once, so the same editor paints twice and closing one
 *    closes the other;
 *  - a group whose active tab is a tab it does not hold, so a tab switch shows a
 *    pane that is not in its strip;
 *  - closing a tab in one group closing the other group's editor;
 *  - a split that loses an unsaved buffer, a group's scroll, or a diff tab.
 *
 * The shell (`components/AppShell.tsx`) owns one layout, and every control — the
 * panel's split button, a tab's menu, a drag, a close — is one of these functions.
 * There is no second record of "which tabs are open": the tab records stay in
 * `fileTabs`, `terminalTabs`, `artifactTabs` and the side tabs, and a group holds
 * their ids.
 */

export const MAX_EDITOR_GROUPS = 2;
export const DEFAULT_SPLIT_RATIO = 0.5;
/** The split's two columns stay readable: neither side under a fifth of the panel. */
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.8;

export interface EditorGroup {
  id: string;
  /** The tab ids this group holds, in the order its strip shows them. */
  tabIds: string[];
  /** This group's own active tab. Independent of every other group, by design. */
  activeTabId: string | null;
}

export interface EditorLayout {
  groups: EditorGroup[];
  /** The group that takes a new tab, a keyboard shortcut, and the panel's focus. */
  activeGroupId: string;
  /** Group 0's share of the panel's width, as a fraction. */
  ratio: number;
}

export const FIRST_GROUP_ID = "editor-group-1";
export const SECOND_GROUP_ID = "editor-group-2";

/** One group, holding the tabs. This is the unsplit panel. */
export function createEditorLayout(
  tabIds: readonly string[] = [],
  activeTabId: string | null = null,
): EditorLayout {
  return {
    groups: [{ id: FIRST_GROUP_ID, tabIds: [...tabIds], activeTabId }],
    activeGroupId: FIRST_GROUP_ID,
    ratio: DEFAULT_SPLIT_RATIO,
  };
}

export function activeGroupIndex(layout: EditorLayout): number {
  const index = layout.groups.findIndex((group) => group.id === layout.activeGroupId);
  return index === -1 ? 0 : index;
}

export function activeGroup(layout: EditorLayout): EditorGroup {
  return layout.groups[activeGroupIndex(layout)];
}

export function groupOfTab(layout: EditorLayout, tabId: string): EditorGroup | null {
  return layout.groups.find((group) => group.tabIds.includes(tabId)) ?? null;
}

export function groupById(layout: EditorLayout, groupId: string): EditorGroup | null {
  return layout.groups.find((group) => group.id === groupId) ?? null;
}

/** Every tab id, in the order the groups show them. The panel's whole tab set. */
export function layoutTabIds(layout: EditorLayout): string[] {
  return layout.groups.flatMap((group) => group.tabIds);
}

export function isSplit(layout: EditorLayout): boolean {
  return layout.groups.length > 1;
}

/**
 * Put a tab in a group and make it the group's active tab.
 *
 * A tab id exists in one group, so an id already in another group moves: opening
 * a file that is open in the other group focuses it there rather than showing the
 * same editor twice. That is VS Code's behaviour for a preview tab, and it is the
 * only answer that keeps "closing this tab" meaning one thing.
 */
export function openInGroup(
  layout: EditorLayout,
  tabId: string,
  options: { groupId?: string; activate?: boolean; index?: number } = {},
): EditorLayout {
  const activate = options.activate ?? true;
  const home = groupOfTab(layout, tabId);
  const targetId = options.groupId ?? layout.activeGroupId;
  const target = groupById(layout, targetId) ?? layout.groups[0];
  if (!target) return layout;

  if (home && home.id === target.id) {
    if (!activate || home.activeTabId === tabId) return layout;
    return {
      ...layout,
      activeGroupId: target.id,
      groups: layout.groups.map((group) => (group.id === target.id ? { ...group, activeTabId: tabId } : group)),
    };
  }

  const groups = layout.groups.map((group) => {
    const without = group.tabIds.filter((id) => id !== tabId);
    const isActiveGroup = group.id === target.id;
    const tabIds = isActiveGroup ? insertAt(without, tabId, options.index) : without;
    const activeTabId = isActiveGroup
      ? (activate ? tabId : keepActive(without, group.activeTabId === tabId ? null : group.activeTabId))
      : keepActive(without, group.activeTabId === tabId ? null : group.activeTabId);
    return { ...group, tabIds, activeTabId };
  });
  return { ...layout, groups, activeGroupId: target.id };
}

function insertAt(tabIds: string[], tabId: string, index?: number): string[] {
  if (index === undefined || index < 0 || index >= tabIds.length) return [...tabIds, tabId];
  return [...tabIds.slice(0, index), tabId, ...tabIds.slice(index)];
}

/** An active tab id that is still in the group, else the group's last tab. */
function keepActive(tabIds: string[], activeTabId: string | null): string | null {
  if (activeTabId && tabIds.includes(activeTabId)) return activeTabId;
  return tabIds.length ? tabIds[tabIds.length - 1] : null;
}

/** The group's active tab changes; the group becomes the active group. */
export function focusTab(layout: EditorLayout, groupId: string, tabId: string): EditorLayout {
  const group = groupById(layout, groupId);
  if (!group || !group.tabIds.includes(tabId)) return layout;
  return {
    ...layout,
    activeGroupId: groupId,
    groups: layout.groups.map((item) => (item.id === groupId ? { ...item, activeTabId: tabId } : item)),
  };
}

/** A tab whose group is unknown (the panel picked it from the strip): focus its group. */
export function focusTabAnywhere(layout: EditorLayout, tabId: string): EditorLayout {
  const group = groupOfTab(layout, tabId);
  if (!group) return layout;
  return focusTab(layout, group.id, tabId);
}

/**
 * "Show this tab", from anyone: the panel's tab strip, a card in the chat that
 * opens a file, a search result, a session's side chat.
 *
 * A tab the layout already holds is shown in the column that holds it, and that
 * column becomes the active one — the panel does not steal a tab out of the right
 * column because the left one had the focus. A tab nobody holds joins the active
 * column. This is the one entry point the shell's `setActiveFileTabId` uses, so
 * every "show this" goes through the layout and the layout never drifts from the
 * strips.
 */
export function showTab(layout: EditorLayout, tabId: string): EditorLayout {
  const home = groupOfTab(layout, tabId);
  return home ? focusTab(layout, home.id, tabId) : openInGroup(layout, tabId);
}

/**
 * One tab becomes another: same column, same slot, and the column keeps showing it.
 *
 * A workspace shell restarted from its own header is a new process, and the shell's
 * id *is* the tab's id, so the tab has to change identity under the reader. The
 * obvious pair — `closeTabs` then `showTab` for the new id — is what moves the
 * reader: `closeTabs` falls the column back to the tab that is **last in its
 * strip**, and a caller that then asks for the new id with the usual "keep the
 * active tab unless it is the tab that closed" updater reads the layout *after*
 * that write, so it is handed that fallback, never the closed id, and keeps it.
 * The restarted shell ends up mounted, listed in the strip, and hidden behind a
 * document nobody picked.
 *
 * One write, in place: the slot, the order, the column and the shown tab stay
 * exactly where the reader left them.
 */
export function swapTab(layout: EditorLayout, fromTabId: string, toTabId: string): EditorLayout {
  const home = groupOfTab(layout, fromTabId);
  // A tab no column holds has no slot to inherit: the replacement joins the active
  // column, the same rule `showTab` uses for a tab that arrives unowned.
  if (!home) return openInGroup(layout, toTabId);
  const groups = layout.groups.map((group) => {
    if (group.id === home.id) {
      // The closed tab's slot is the replacement's slot. A record that already
      // lists the replacement id keeps one copy — a tab in two slots is the same
      // editor painted twice, the invariant this module exists for — and the
      // earlier copy is the one the strip is already showing.
      const tabIds: string[] = [];
      for (const id of group.tabIds) {
        const mapped = id === fromTabId ? toTabId : id;
        if (mapped === toTabId && tabIds.includes(toTabId)) continue;
        tabIds.push(mapped);
      }
      return { ...group, tabIds, activeTabId: toTabId };
    }
    if (!group.tabIds.includes(toTabId)) return group;
    // One tab, one column: a record that already lists the replacement id in a
    // *different* column loses it here, rather than painting the same shell twice.
    const tabIds = group.tabIds.filter((id) => id !== toTabId);
    return {
      ...group,
      tabIds,
      activeTabId: keepActive(tabIds, group.activeTabId === toTabId ? null : group.activeTabId),
    };
  });
  return { ...layout, groups, activeGroupId: home.id };
}

export function focusGroup(layout: EditorLayout, groupId: string): EditorLayout {
  if (layout.activeGroupId === groupId || !groupById(layout, groupId)) return layout;
  return { ...layout, activeGroupId: groupId };
}

/**
 * Split: move a tab (the group's active tab by default) into a group of its own.
 *
 * A group that is already split sends the tab to its neighbour — the panel has two
 * columns, and "split right" on the right column means "over there", which is what
 * the second column's own split control does.
 *
 * The tab *moves*. A copy would be a second editor on the same document, and the
 * app's editors own their unsaved buffer: two views of one buffer would be two
 * drafts, one save, and a tab that says "unsaved" in one strip and not the other.
 */
export function splitGroup(
  layout: EditorLayout,
  groupId: string,
  options: { tabId?: string; index?: number } = {},
): EditorLayout {
  const source = groupById(layout, groupId);
  if (!source) return layout;
  const tabId = options.tabId ?? source.activeTabId;
  if (!tabId || !source.tabIds.includes(tabId)) return layout;

  if (layout.groups.length >= MAX_EDITOR_GROUPS) {
    const other = layout.groups.find((group) => group.id !== groupId);
    return other ? moveTab(layout, tabId, other.id) : layout;
  }

  const nextId = layout.groups.some((group) => group.id === SECOND_GROUP_ID)
    ? nextGroupId(layout)
    : SECOND_GROUP_ID;
  const groups = layout.groups.map((group) => {
    if (group.id !== groupId) return group;
    const tabIds = group.tabIds.filter((id) => id !== tabId);
    return { ...group, tabIds, activeTabId: keepActive(tabIds, group.activeTabId) };
  });
  const newGroup: EditorGroup = {
    id: nextId,
    tabIds: [tabId],
    activeTabId: tabId,
  };
  // The new group sits to the right of the group it came from.
  const sourceIndex = layout.groups.findIndex((group) => group.id === groupId);
  const groupsOut = [...groups];
  groupsOut.splice(sourceIndex + 1, 0, newGroup);
  return { ...layout, groups: groupsOut, activeGroupId: nextId };
}

function nextGroupId(layout: EditorLayout): string {
  let index = 1;
  while (layout.groups.some((group) => group.id === `editor-group-${index + 1}`)) index += 1;
  return `editor-group-${index + 1}`;
}

/** Move a tab to another group, keeping the buffers, the scroll and the diff. */
export function moveTab(layout: EditorLayout, tabId: string, toGroupId: string, index?: number): EditorLayout {
  const target = groupById(layout, toGroupId);
  const from = groupOfTab(layout, tabId);
  if (!target || !from || from.id === toGroupId) return layout;

  const groups = layout.groups.map((group) => {
    if (group.tabIds.includes(tabId) && group.id !== toGroupId) {
      const tabIds = group.tabIds.filter((id) => id !== tabId);
      return { ...group, tabIds, activeTabId: keepActive(tabIds, group.activeTabId) };
    }
    if (group.id === toGroupId) {
      const tabIds = insertAt(group.tabIds.filter((id) => id !== tabId), tabId, index);
      return { ...group, tabIds, activeTabId: tabId };
    }
    return group;
  });
  return { ...layout, groups, activeGroupId: toGroupId };
}

/** Reorder a group's strip. */
export function moveTabWithinGroup(
  layout: EditorLayout,
  groupId: string,
  sourceTabId: string,
  targetTabId: string,
  after: boolean,
): EditorLayout {
  const group = groupById(layout, groupId);
  if (!group) return layout;
  const ids = [...group.tabIds];
  const from = ids.indexOf(sourceTabId);
  if (from === -1) return layout;
  ids.splice(from, 1);
  const target = ids.indexOf(targetTabId);
  if (target === -1) return layout;
  ids.splice(after ? target + 1 : target, 0, sourceTabId);
  return { ...layout, groups: layout.groups.map((item) => (item.id === groupId ? { ...item, tabIds: ids } : item)) };
}

/**
 * Tabs are gone. Their groups fall back to a tab that is still there, and no other
 * group loses anything: closing a tab in the left column has never closed an editor
 * in the right one.
 */
export function closeTabs(layout: EditorLayout, tabIds: readonly string[]): EditorLayout {
  const closing = new Set(tabIds);
  if (!closing.size) return layout;
  const groups = layout.groups.map((group) => {
    const ids = group.tabIds.filter((id) => !closing.has(id));
    if (ids.length === group.tabIds.length) return group;
    return { ...group, tabIds: ids, activeTabId: keepActive(ids, group.activeTabId) };
  });
  const activeGroupId = groupById(layout, layout.activeGroupId) ? layout.activeGroupId : groups[0]?.id ?? FIRST_GROUP_ID;
  return { ...layout, groups, activeGroupId };
}

/**
 * Take a group out of the layout.
 *
 * Its tabs go to its neighbour, at the end of that strip: the app's "close the
 * split" closes the split, not the reader's work. The caller that really means to
 * close the editors passes their ids to `closeTabs` first — the dirty prompts
 * belong to the shell, which owns the buffers.
 */
export function dropGroup(layout: EditorLayout, groupId: string): EditorLayout {
  if (layout.groups.length <= 1) return layout;
  const index = layout.groups.findIndex((group) => group.id === groupId);
  if (index === -1) return layout;
  const group = layout.groups[index];
  const neighbours = layout.groups.filter((item) => item.id !== groupId);
  const survivor = neighbours[Math.min(index, neighbours.length - 1)];
  if (!survivor) return createEditorLayout(group.tabIds, group.activeTabId);

  const groups = neighbours.map((item) => (item.id === survivor.id
    ? {
        ...item,
        tabIds: [...item.tabIds, ...group.tabIds.filter((id) => !item.tabIds.includes(id))],
        activeTabId: item.activeTabId ?? group.activeTabId,
      }
    : item));
  const activeGroupId = layout.activeGroupId === groupId ? survivor.id : layout.activeGroupId;
  const merged = groups.map((item) => (item.id === activeGroupId
    ? { ...item, activeTabId: keepActive(item.tabIds, item.activeTabId) }
    : item));
  return { ...layout, groups: merged, activeGroupId };
}

/** Back to one group: every tab of every group, in the order the panel showed them. */
export function collapseToSingleGroup(layout: EditorLayout): EditorLayout {
  if (layout.groups.length <= 1) return layout;
  const active = activeGroup(layout);
  const tabIds = layoutTabIds(layout);
  const activeTabId = active.activeTabId && tabIds.includes(active.activeTabId)
    ? active.activeTabId
    : tabIds.length
      ? tabIds[0]
      : null;
  return {
    groups: [{ id: FIRST_GROUP_ID, tabIds, activeTabId }],
    activeGroupId: FIRST_GROUP_ID,
    ratio: DEFAULT_SPLIT_RATIO,
  };
}

export function withSplitRatio(layout: EditorLayout, ratio: number): EditorLayout {
  const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
  return Number.isFinite(clamped) ? { ...layout, ratio: clamped } : layout;
}

/**
 * The shape that goes into the workspace record.
 *
 * `lib/workspace-state.ts` stores tabs by path, so a group stores tab ids and the
 * restore side resolves them against the tabs it reopened. A group whose active
 * tab is not in its list is dropped on the way in, and an unknown id is skipped: a
 * half-written record from an older build reopens as a single group, never as a
 * panel with a pane no strip can select.
 */
export interface PersistedEditorGroup {
  tabIds: string[];
  activeTabId: string | null;
}

export interface PersistedEditorLayout {
  groups: PersistedEditorGroup[];
  activeGroupId: string;
  ratio: number;
}

export function persistedEditorLayout(layout: EditorLayout): PersistedEditorLayout {
  return {
    groups: layout.groups.map((group) => ({ tabIds: [...group.tabIds], activeTabId: group.activeTabId })),
    activeGroupId: layout.activeGroupId,
    ratio: layout.ratio,
  };
}

export function layoutFromPersisted(
  raw: PersistedEditorLayout | null | undefined,
  knownTabIds: readonly string[],
): EditorLayout | null {
  if (!raw || !Array.isArray(raw.groups) || raw.groups.length === 0) return null;
  const known = new Set(knownTabIds);
  const claimed = new Set<string>();
  const groups: EditorGroup[] = [];
  raw.groups.slice(0, MAX_EDITOR_GROUPS).forEach((rawGroup, index) => {
    const tabIds = (rawGroup.tabIds ?? []).filter((id) => known.has(id) && !claimed.has(id));
    for (const id of tabIds) claimed.add(id);
    const activeTabId = rawGroup.activeTabId && tabIds.includes(rawGroup.activeTabId)
      ? rawGroup.activeTabId
      : tabIds.length
        ? tabIds[0]
        : null;
    // Ids are positional: the first group is the first column. An id from an older
    // build is not trusted, because a stale id leaves `activeGroupId` pointing at a
    // column that is not in the layout.
    groups.push({ id: `editor-group-${index + 1}`, tabIds, activeTabId });
  });
  if (!groups.length) return null;
  const activeGroupId = groups.some((group) => group.id === raw.activeGroupId)
    ? raw.activeGroupId
    : groups[0].id;
  const ratio = typeof raw.ratio === "number" && raw.ratio >= MIN_SPLIT_RATIO && raw.ratio <= MAX_SPLIT_RATIO
    ? raw.ratio
    : DEFAULT_SPLIT_RATIO;
  return { groups, activeGroupId, ratio };
}
