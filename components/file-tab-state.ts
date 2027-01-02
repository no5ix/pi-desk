// The test file loads this module directly under `node --experimental-strip-types`,
// which resolves specifiers as written and knows nothing about tsconfig path aliases:
// an `@/lib/...` VALUE import here is an `ERR_MODULE_NOT_FOUND` that kills every test in
// `file-tab-state.test.mjs` (the documented fork rule — sibling specifiers carry the `.ts`
// extension; type-only imports are erased and may keep the alias).
import { defaultFileDisplayModeForPath, type FileViewerState } from "../lib/file-viewer-state.ts";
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
  /** The checkout the Diff mode reads, when the click named one (a Git view row). */
  diffCwd?: string | null;
  /** The other file of a "Select for Compare" pair. */
  compareWith?: string | null;
  tabId: string;
}

/**
 * Does this tab carry a diff source — a session's record, a commit's change, or a
 * comparison pair? The three are one choice (`openFileTab`), so they are asked for
 * and cleared together, and a plain open has to notice it is clearing one.
 */
function tabCarriesDiffSource(tab: Pick<Tab, "diffSessionId" | "diffCommitSha" | "compareWith" | "diffCwd">): boolean {
  return Boolean(tab.diffSessionId || tab.diffCommitSha || tab.compareWith || tab.diffCwd);
}

/**
 * A **live** bound on the panel's editors, beside the record's
 * `MAX_PANEL_FILE_TABS` (60) which only bounds what a reload restores.
 *
 * The strip is not the cost. Each open editor is a Monaco document, and the model
 * registry's closer is the tab list: a tab that stays open keeps its model, and one
 * day of clicking through a large tree grows the strip, the parked text and the live
 * models together with no ceiling. So the list is bounded where it is written, by the
 * same function every opener goes through.
 *
 * It sits **above** the record's cap on purpose: a tab the panel would restore is
 * never the one this evicts, so the bound cannot quietly discard a document the
 * reader expects to find after a reload.
 */
export const MAX_LIVE_EDITOR_TABS = 80;

/** The tabs that carry a document: a file, a comparison, an untitled buffer. A
 * shell, an artifact, a Git view, a side chat and a chat tab own no document. */
function isEditorTab(tab: Tab): boolean {
  return tab.kind === "untitled" || (!tab.kind && typeof tab.filePath === "string" && tab.filePath.length > 0);
}

/**
 * Evict the oldest editors over the bound.
 *
 * Never the tab just opened (the reader is looking at it), and never one with
 * unsaved words: a tab with a draft is the reader's typing, and closing it to make
 * room is data loss the reader never asked for. When every over-cap tab is dirty,
 * the list goes over the cap by design: the bound is a memory rule, not a licence to
 * discard a buffer.
 */
function capEditorTabs(tabs: Tab[], keepId: string): Tab[] {
  const editors = tabs.filter(isEditorTab);
  const overflow = editors.length - MAX_LIVE_EDITOR_TABS;
  if (overflow <= 0) return tabs;
  const closable = editors.filter((tab) => tab.id !== keepId && !tab.dirty && !tab.draft);
  if (closable.length === 0) return tabs;
  const drop = new Set(closable.slice(0, Math.min(overflow, closable.length)).map((tab) => tab.id));
  return tabs.filter((tab) => !drop.has(tab.id));
}

export function openFileTab(tabs: Tab[], input: OpenFileTabInput): Tab[] {
  const existing = tabs.find((tab) => tab.id === input.tabId);
  if (!existing) {
    return capEditorTabs([...tabs, {
      id: input.tabId,
      label: input.fileName,
      filePath: input.filePath,
      sourceSessionId: input.sourceSessionId,
      diffSessionId: input.diffSessionId,
      diffCommitSha: input.diffCommitSha,
      diffCwd: input.diffCwd,
      compareWith: input.compareWith,
      initialDisplayMode: input.modeHint,
      page: input.page,
      revealLine: input.revealLine,
      revealToken: input.revealToken,
      viewerState: input.modeHint ? {
        displayMode: input.modeHint,
        // An explicit open mode (for example, a Git changed-file row) is a
        // deliberate request and must override the tab's previous view choice.
        displayModePicked: true,
        wrapLines: false,
        scrollTop: 0,
        scrollLeft: 0,
        tocOpen: false,
      } : undefined,
      viewerRevision: 0,
    }], input.tabId);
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
  const namesDiffSource = input.diffSessionId !== undefined
    || input.diffCommitSha !== undefined
    || input.compareWith !== undefined
    || input.diffCwd !== undefined;
  const diffSourceChanged =
    (input.diffSessionId !== undefined && existing.diffSessionId !== input.diffSessionId)
    || (input.diffCommitSha !== undefined && existing.diffCommitSha !== input.diffCommitSha)
    || (input.compareWith !== undefined && existing.compareWith !== input.compareWith)
    || (input.diffCwd !== undefined && existing.diffCwd !== input.diffCwd)
    // A plain open (no mode hint) of a tab that carries a diff is the reader
    // asking for the file, and the answer must be the file.
    || (!input.modeHint && !namesDiffSource && tabCarriesDiffSource(existing));
  if (sourceUnchanged && !input.modeHint && !pageChanged && !diffSourceChanged && !revealChanged) return tabs;

  return tabs.map((tab) => {
    if (tab.id !== input.tabId) return tab;
    const next: Tab = { ...tab };
    let bumpRevision = false;
    if (sourceChanged) {
      next.sourceSessionId = input.sourceSessionId;
      bumpRevision = true;
    }
    // The diff's source is one choice, not three fields. A session's record, a
    // commit's change and a comparison pair are three answers to the same request,
    // and a tab carrying two has nothing that says which one the reader just asked
    // for: the pane's own rule prefers the session, so clicking a commit's row on a
    // tab that came from an `Edited files` card kept showing the session's diff,
    // and a session card opening a tab that remembered a commit kept the commit.
    // Naming one source therefore writes all three, and a plain open (no mode
    // hint) clears them — the reader clicked a file, so the reader gets the file.
    const namedSession = input.diffSessionId !== undefined ? input.diffSessionId : null;
    const namedCommit = input.diffCommitSha !== undefined ? input.diffCommitSha : null;
    const namedCompare = input.compareWith !== undefined ? input.compareWith : null;
    const namedRepo = input.diffCwd !== undefined ? input.diffCwd : null;
    if (namesDiffSource) {
      if (tab.diffSessionId !== namedSession) next.diffSessionId = namedSession;
      if (tab.diffCommitSha !== namedCommit) {
        next.diffCommitSha = namedCommit;
        bumpRevision = true;
      }
      if (tab.compareWith !== namedCompare) {
        next.compareWith = namedCompare;
        bumpRevision = true;
      }
      // The repository is part of the source: the same file path diffed in another
      // checkout is another question, and the viewer's diff identity moves with it.
      if (tab.diffCwd !== namedRepo) next.diffCwd = namedRepo;
    }
    if (!input.modeHint && !namesDiffSource && tabCarriesDiffSource(tab)) {
      // Clearing is a source change with a mode in it: the tab stops being a diff
      // view, so its recorded mode stops claiming one.
      next.diffSessionId = null;
      next.diffCommitSha = null;
      next.compareWith = null;
      next.diffCwd = null;
      // The tab claims **no** view of its own, so the shell's default answers when the
      // viewer opens it: the buffer on the desktop, the rendered document on the web, and
      // the file's own view for a file with neither. A view written here is a claim the
      // reader never made; a hard-coded view can outlive the shell default.
      next.initialDisplayMode = undefined;
      next.viewerState = {
        displayMode: defaultFileDisplayModeForPath(tab.filePath),
        // Not a pick: the record only carries the shell's default, so a moved default
        // still reaches this tab the next time it opens.
        displayModePicked: false,
        wrapLines: tab.viewerState?.wrapLines ?? false,
        scrollTop: tab.viewerState?.scrollTop ?? 0,
        scrollLeft: tab.viewerState?.scrollLeft ?? 0,
        tocOpen: tab.viewerState?.tocOpen ?? false,
      };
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
        // The caller explicitly requested this view; do not let a prior Edit/Preview
        // choice on the same tab override it when the viewer resolves its initial mode.
        displayModePicked: true,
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

  // The same rule every sibling reducer states: **an answer the list already carries changes
  // nothing**. The viewer reports its mode, wrap and scroll as the reader moves them, and its
  // effect re-reports on every deps change; a new tab array for a state the tab already holds
  // re-renders the shell, and the render re-fires the report — React's "Maximum update depth
  // exceeded" at one cycle per frame (FileViewer's reset/report effect through
  // `handleFileViewerStateChange`), measured in the console of a live session.
  const current = tabs[index].viewerState;
  if (current
    && current.displayMode === viewerState.displayMode
    && (current.displayModePicked ?? undefined) === (viewerState.displayModePicked ?? undefined)
    && (current.wrapLines ?? undefined) === (viewerState.wrapLines ?? undefined)
    && current.scrollTop === viewerState.scrollTop
    && current.scrollLeft === viewerState.scrollLeft
    && (current.tocOpen ?? undefined) === (viewerState.tocOpen ?? undefined)) {
    return tabs;
  }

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

/**
 * The path of a temp file's last comparison snapshot, kept on the tab.
 *
 * The tab is the only thing that knows it wrote one: the path is the server's, and the
 * mark the shell holds is a path. Without the answer on the tab, every press of
 * "Select for Compare" on `Untitled-2` would write a snapshot the tab cannot point at,
 * and the row that says "marked" could not tell the reader that the marked path is
 * this buffer. A tab id that matches no tab changes nothing — the same rule as
 * `setTabDraft`, because a report about a closed tab is news about nothing.
 */
export function setTabCompareSnapshot(tabs: Tab[], tabId: string, snapshotPath: string | null): Tab[] {
  const current = tabs.find((tab) => tab.id === tabId);
  if (!current || current.compareSnapshotPath === snapshotPath) return tabs;
  return tabs.map((tab) => (tab.id === tabId ? { ...tab, compareSnapshotPath: snapshotPath } : tab));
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
