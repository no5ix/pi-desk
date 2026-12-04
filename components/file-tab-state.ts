import type { FileViewerState } from "@/lib/file-viewer-state";
import type { IndentSetting } from "@/lib/editor/document-settings";
import type { Tab } from "./TabBar";

interface OpenFileTabInput {
  fileName: string;
  filePath: string;
  /** The mode the tab opens in: a diff, or the editor. */
  modeHint?: "diff" | "edit";
  page?: number;
  /** Jump the viewer to this line (a workspace search result). */
  revealLine?: number;
  /**
   * Which reveal request this is. A line is an instruction, and pressing the same
   * result twice is a second instruction: without a token the tab already holds
   * the line, the prop does not change, and the viewer never moves.
   */
  revealToken?: number;
  sourceSessionId?: string | null;
  /** Show the diff this session recorded, not the working tree's. */
  diffSessionId?: string | null;
  /** The commit whose file the Diff mode reads, for a commit panel file row. */
  diffCommitSha?: string | null;
  /** The other file of a "Select for Compare" pair. */
  compareWith?: string | null;
  tabId: string;
}

export function openFileTab(tabs: Tab[], input: OpenFileTabInput): Tab[] {
  const existing = tabs.find((tab) => tab.id === input.tabId);
  if (!existing) {
    return [...tabs, {
      id: input.tabId,
      label: input.fileName,
      filePath: input.filePath,
      sourceSessionId: input.sourceSessionId,
      diffSessionId: input.diffSessionId,
      diffCommitSha: input.diffCommitSha,
      compareWith: input.compareWith,
      initialDisplayMode: input.modeHint,
      page: input.page,
      revealLine: input.revealLine,
      revealToken: input.revealToken,
      viewerState: input.modeHint ? {
        displayMode: input.modeHint,
        wrapLines: false,
        scrollTop: 0,
        scrollLeft: 0,
        tocOpen: false,
      } : undefined,
      viewerRevision: 0,
    }];
  }

  const sourceChanged = Boolean(
    input.sourceSessionId && existing.sourceSessionId !== input.sourceSessionId,
  );
  const sourceUnchanged = !sourceChanged;
  const pageChanged = existing.page !== input.page;
  // A reveal is a request, not a description of the tab: a new token is news even
  // when the line is the one the tab already carries, and the file is the one the
  // reader is looking at. Swallowing it is how a search result stops answering.
  const revealChanged = input.revealLine !== undefined
    && (input.revealToken !== undefined
      ? existing.revealToken !== input.revealToken
      : existing.revealLine !== input.revealLine);
  const diffSourceChanged =
    (input.diffSessionId !== undefined && existing.diffSessionId !== input.diffSessionId)
    || (input.diffCommitSha !== undefined && existing.diffCommitSha !== input.diffCommitSha)
    || (input.compareWith !== undefined && existing.compareWith !== input.compareWith);
  if (sourceUnchanged && !input.modeHint && !pageChanged && !diffSourceChanged && !revealChanged) return tabs;

  return tabs.map((tab) => {
    if (tab.id !== input.tabId) return tab;
    const next: Tab = { ...tab };
    let bumpRevision = false;
    if (sourceChanged) {
      next.sourceSessionId = input.sourceSessionId;
      bumpRevision = true;
    }
    if (input.diffSessionId !== undefined && tab.diffSessionId !== input.diffSessionId) {
      next.diffSessionId = input.diffSessionId;
    }
    if (input.diffCommitSha !== undefined && tab.diffCommitSha !== input.diffCommitSha) {
      next.diffCommitSha = input.diffCommitSha;
      bumpRevision = true;
    }
    if (input.compareWith !== undefined && tab.compareWith !== input.compareWith) {
      next.compareWith = input.compareWith;
      bumpRevision = true;
    }
    if (pageChanged) {
      next.page = input.page;
      bumpRevision = true;
    }
    // A search result's line is an instruction, not a mode: the tab records it and
    // the viewer scrolls to it. No revision bump — a tab does not remount for a
    // jump, so a buffer the reader was typing keeps its undo history.
    if (input.revealLine !== undefined) {
      if (tab.revealLine !== input.revealLine) next.revealLine = input.revealLine;
      if (input.revealToken !== undefined && tab.revealToken !== input.revealToken) {
        next.revealToken = input.revealToken;
      }
    }
    if (input.modeHint) {
      next.initialDisplayMode = input.modeHint;
      next.viewerState = {
        displayMode: input.modeHint,
        wrapLines: tab.viewerState?.wrapLines ?? false,
        scrollTop: 0,
        scrollLeft: 0,
        // The outline is the reader's column, not the mode's: a tab opened as a diff
        // keeps the contents they had open, and a diff that has no outline for the
        // mode simply never shows one.
        tocOpen: tab.viewerState?.tocOpen ?? false,
      };
      bumpRevision = true;
    }
    if (bumpRevision) next.viewerRevision = (tab.viewerRevision ?? 0) + 1;
    return next;
  });
}

export function saveFileViewerState(
  tabs: Tab[],
  tabId: string,
  viewerRevision: number,
  viewerState: FileViewerState,
): Tab[] {
  const index = tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1 || (tabs[index].viewerRevision ?? 0) !== viewerRevision) return tabs;

  const next = [...tabs];
  next[index] = { ...next[index], viewerState };
  return next;
}

/**
 * The editor's answer, addressed by tab id: the buffer, and whether it is unsaved.
 *
 * Both start from the same rule, and the rule is load-bearing: **an answer the list
 * cannot use changes nothing** — no tab with that id, or the value the tab already
 * carries.
 * `tabs.map` is a brand new array on every call, so an answer addressed to an id the
 * list does not hold — a viewer mounted for a terminal tab, whose `filePath` is the
 * shell's cwd — hands the shell a new state on every render, and the render re-fires
 * the answer. That is not a slow panel, it is React's "Maximum update depth exceeded"
 * at one cycle per frame, which is what a restored terminal tab used to open.
 *
 * The buffer's report carries the flag with it, because they are one fact: `dirty`
 * means "this tab holds words the disk does not", which is exactly "this tab holds a
 * buffer". Reported apart, they were two chances to lie. A tab switch unmounts the
 * viewer, and the report that carries the flag is an effect, which a component that is
 * gone never runs — so a switch that wrote the file to disk left the tab wearing the
 * unsaved dot, the close confirm asking about bytes the disk already held, and the
 * workspace's Find and Replace refusing that file as dirty, until the next mount said
 * the truth. One reducer, one answer.
 */
export function setTabDraft(tabs: Tab[], tabId: string, draft: string | null): Tab[] {
  const current = tabs.find((tab) => tab.id === tabId);
  const dirty = draft !== null;
  if (!current || (current.draft === draft && Boolean(current.dirty) === dirty)) return tabs;
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, draft, dirty } : tab));
}

/** The dirty flag, kept on the tab so the tab bar says so and closing asks. A flag
 *  the tab already carries is the same news, so it changes nothing.
 *
 *  Kept for the reports that name dirtiness alone — the viewer's own report, and the
 *  closing report the machine makes after its flush. The buffer's report
 *  (`setTabDraft`) carries the flag with it, because the two are one fact: see
 *  `setTabDraft`.
 */
export function setTabDirty(tabs: Tab[], tabId: string, dirty: boolean): Tab[] {
  const current = tabs.find((tab) => tab.id === tabId);
  if (!current || Boolean(current.dirty) === dirty) return tabs;
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, dirty } : tab));
}

/**
 * The syntax a document is read in, chosen in the header's menu.
 *
 * The setting is the tab's, and a choice the tab already carries is the same news, so
 * the array comes back untouched: the shell answers a report with a new tab array, and
 * an array that is new every render is a render loop. `null` is not "no language", it
 * is "the file's own" — the extension's answer, which is what the tab opens with.
 */
export function setTabLanguage(tabs: Tab[], tabId: string, language: string | null): Tab[] {
  const current = tabs.find((tab) => tab.id === tabId);
  if (!current || (current.languageOverride ?? null) === language) return tabs;
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, languageOverride: language } : tab));
}

/**
 * How a document indents, chosen in the header's menu.
 *
 * Two objects are the same setting when the kind and the size agree — the identity of
 * a `{kind, size}` pair is not its reference, and an array rebuilt on every click that
 * changed nothing is the render loop the rule above exists to stop. `null` puts the
 * document back on the editor's own reading of the file.
 */
export function setTabIndent(tabs: Tab[], tabId: string, indent: IndentSetting | null): Tab[] {
  const current = tabs.find((tab) => tab.id === tabId);
  if (!current) return tabs;
  const before = current.indentOverride ?? null;
  if (before === null && indent === null) return tabs;
  if (before !== null && indent !== null && before.kind === indent.kind && before.size === indent.size) return tabs;
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, indentOverride: indent } : tab));
}
