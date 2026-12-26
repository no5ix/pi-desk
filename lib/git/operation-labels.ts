import type { Translate, TranslationParams } from "../i18n/types.ts";

/**
 * The words for a git operation that is **running**.
 *
 * The Git view's bottom row has to read as progress — `Pushing the branch main…`,
 * not `Push it`. Every one of those labels used to be written by the call site
 * that pressed the button, and every call site chose a **menu item's** words:
 * `Push it`, `Fetch its remote`, `Delete`. A second after the press those read as
 * facts about the repository, and the operations whose call sites never passed a
 * label at all (the conflict dialog's accept, the favourite pin, a shelf apply)
 * printed **nothing**: the row sat on the branch's news while git was working.
 *
 * So the words come from the command and its parameters, in one table, and the
 * hook that runs the command reports them (see `useGitMutation`): a call site
 * cannot forget them, and cannot name the running operation with its own menu
 * label. A caller that knows something the command name does not say — that a
 * `deleteBranch` press is on a **tag**, that a merge is an AI merge at some
 * verification level — names the operation with a `GitOperationHint` instead.
 *
 * Every key is progressive in every locale, and `withRunningMark` appends the
 * ellipsis at render, so these keys stay usable outside the status row.
 */

/** A caller's own words for a running operation, when the command name is not enough. */
export interface GitOperationHint {
  key: string;
  params?: TranslationParams;
}

interface GitOperationRule {
  /** The message key for the plain form of this command. */
  key: string;
  /**
   * A params field whose value picks a `<key>.<value>` variant: a `rebaseAction`
   * is a different piece of news per action, and a hard reset is not a soft one.
   * A boolean field selects `<key>.<field>` when it is true (a force push).
   */
  variant?: string;
  /** The variant suffixes this module can produce, so the locales can be checked against them. */
  variants?: readonly string[];
  /** The key when the params' shape, not a value, decides it (a shelf of *some* files is not a shelf of *all*). */
  keyFor?: (params: Record<string, unknown>) => string;
  /** The words' interpolation, read from the command's own params. */
  params?: (params: Record<string, unknown>) => TranslationParams;
}

const SHORT_HASH = 7;

function stringOf(params: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = params[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function shortHash(params: Record<string, unknown>): string {
  const hash = stringOf(params, "hash", "hashes");
  return hash.length > SHORT_HASH ? hash.slice(0, SHORT_HASH) : hash;
}

/** One file: the command names it, or its first of several. A path is shown whole — the row ellipsizes it. */
function fileOf(params: Record<string, unknown>): string {
  const single = stringOf(params, "filePath", "file", "newPath");
  if (single) return single;
  const list = params.filePaths;
  if (Array.isArray(list)) {
    const first = list.find((entry) => typeof entry === "string" && entry.trim());
    if (typeof first === "string") return first.trim();
  }
  return "";
}

/** How many files the command names — a commit's selections, a rollback's paths. */
function fileCount(params: Record<string, unknown>): number {
  for (const name of ["filePaths", "selections", "files"]) {
    const value = params[name];
    if (Array.isArray(value)) return value.length;
  }
  const single = stringOf(params, "filePath");
  return single ? 1 : 0;
}

/** A commit's subject line, the words the reader typed: useful for a shelf's name. */
function subjectOf(params: Record<string, unknown>): string {
  const message = stringOf(params, "message", "name");
  const firstLine = message.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine;
}

const SHELF = (params: Record<string, unknown>) => stringOf(params, "shelfId", "stashId", "name");

/**
 * The table: every command the Git view can run, the key that names it, and the
 * subject the words interpolate. The command names are the server's own
 * (`MUTATION_SCOPES` in `lib/git/commands.ts` is that list); a command added
 * there without a rule here falls back to `git.op.running`, and
 * `operation-labels.test.mjs` fails so the words are written, not skipped.
 */
const RULES: Record<string, GitOperationRule> = {
  checkoutBranch: { key: "git.op.checkoutBranch", params: (p) => ({ branch: stringOf(p, "branch") }) },
  createBranch: { key: "git.op.createBranch", params: (p) => ({ branch: stringOf(p, "name", "branch") }) },
  // The branches panel's pair press: one running line for both halves, so the status row says
  // what is happening (the branch and its push) instead of showing only the create.
  createBranchAndPush: {
    key: "git.op.createBranchAndPush",
    params: (p) => ({ branch: stringOf(p, "name", "branch") }),
  },
  createBranchFromCommit: {
    key: "git.op.createBranchFromCommit",
    params: (p) => ({ branch: stringOf(p, "name", "branch"), hash: shortHash(p) }),
  },
  deleteBranch: { key: "git.op.deleteBranch", params: (p) => ({ branch: stringOf(p, "branch") }) },
  // A remote branch is a name **under a remote**, so the row's words name both halves:
  // `Deleting the remote branch origin/feature`, never a bare `feature` that reads as a local.
  deleteRemoteBranch: {
    key: "git.op.deleteRemoteBranch",
    params: (p) => ({ remote: stringOf(p, "remote") || "origin", branch: stringOf(p, "branch") }),
  },
  renameBranch: {
    key: "git.op.renameBranch",
    params: (p) => ({ branch: stringOf(p, "oldName"), name: stringOf(p, "newName") }),
  },
  mergeBranch: { key: "git.op.mergeBranch", params: (p) => ({ branch: stringOf(p, "branch") }) },
  mergeBranchForAgent: {
    key: "git.op.mergeBranchForAgent",
    params: (p) => ({ branch: stringOf(p, "branch"), level: stringOf(p, "level") }),
  },
  mergeAction: {
    key: "git.op.mergeAction",
    variant: "action",
    variants: ["continue", "abort"],
  },
  rebaseBranch: { key: "git.op.rebaseBranch", params: (p) => ({ onto: stringOf(p, "onto") }) },
  // `AI Rebase the current branch onto it`: the same git command, and the row's words
  // are the reader's ("onto it" is meaningless once the row is gone), so the branch is
  // named from the params the view passes as its hint.
  rebaseBranchForAgent: {
    key: "git.op.rebaseBranchForAgent",
    params: (p) => ({ branch: stringOf(p, "branch") }),
  },
  rebaseAction: {
    key: "git.op.rebaseAction",
    variant: "action",
    variants: ["continue", "skip", "abort"],
  },
  checkoutAndRebase: {
    key: "git.op.checkoutAndRebase",
    params: (p) => ({ branch: stringOf(p, "branch"), onto: stringOf(p, "onto") }),
  },
  // `AI Checkout and rebase onto the current branch`: the same pair, and the row's
  // own words (the caller passes them as a hint, as the two AI merge rows do), so the
  // status row says a session may be coming — the base in the sentence is the branch
  // the checkout stood on at the press, which is the one the pair rebases onto.
  checkoutAndRebaseBranchForAgent: {
    key: "git.op.checkoutAndRebaseBranchForAgent",
    params: (p) => ({ branch: stringOf(p, "branch"), onto: stringOf(p, "onto") }),
  },
  pushBranch: {
    key: "git.op.pushBranch",
    variant: "force",
    variants: ["force"],
    params: (p) => ({ branch: stringOf(p, "branch") }),
  },
  executePush: { key: "git.op.executePush", params: (p) => ({ branch: stringOf(p, "branch") }) },
  updateBranch: { key: "git.op.updateBranch", params: (p) => ({ branch: stringOf(p, "branch") }) },
  pullBranch: { key: "git.op.pullBranch", params: (p) => ({ branch: stringOf(p, "branch") }) },
  pullRebase: { key: "git.op.pullRebase", params: (p) => ({ branch: stringOf(p, "branch") }) },
  pullMerge: { key: "git.op.pullMerge", params: (p) => ({ branch: stringOf(p, "branch") }) },
  fetchBranch: { key: "git.op.fetchBranch", params: (p) => ({ remote: stringOf(p, "remote") }) },
  // The header's one read-again is the panel's own running sentence, already
  // translated in all three locales — and already trailing off, which
  // `withRunningMark` notices so the row keeps one mark.
  fetchAll: { key: "gitPanel.fetchRunning" },
  commitChanges: { key: "git.op.commitChanges", params: (p) => ({ count: fileCount(p) }) },
  commitAndPush: {
    key: "git.op.commitAndPush",
    params: (p) => ({ count: fileCount(p), branch: stringOf(p, "branch") }),
  },
  amendCommit: { key: "git.op.amendCommit" },
  stageFile: { key: "git.op.stageFile", params: (p) => ({ file: fileOf(p) }) },
  unstageFile: { key: "git.op.unstageFile", params: (p) => ({ file: fileOf(p) }) },
  stageAll: { key: "git.op.stageAll" },
  unstageAll: { key: "git.op.unstageAll" },
  rollbackFile: { key: "git.op.rollbackFile", params: (p) => ({ file: fileOf(p) }) },
  rollbackFiles: { key: "git.op.rollbackFiles", params: (p) => ({ count: fileCount(p) }) },
  deleteFiles: { key: "git.op.deleteFiles", params: (p) => ({ count: fileCount(p) }) },
  shelveChanges: {
    key: "git.op.shelveChanges",
    // Shelving the picked rows names its files; the toolbar's shelf takes the
    // whole working tree and says so.
    keyFor: (p) => (Array.isArray(p.filePaths) && p.filePaths.length ? "git.op.shelveFiles" : "git.op.shelveChanges"),
    params: (p) => ({ count: fileCount(p) }),
  },
  unshelveChanges: {
    key: "git.op.unshelveChanges",
    params: (p) => ({ shelf: SHELF(p) }),
  },
  unshelveFile: {
    key: "git.op.unshelveFile",
    params: (p) => ({ file: fileOf(p), shelf: SHELF(p) }),
  },
  deleteShelve: { key: "git.op.deleteShelve", params: (p) => ({ shelf: SHELF(p) }) },
  ideaShelveChanges: {
    key: "git.op.ideaShelveChanges",
    params: (p) => ({ name: subjectOf(p) }),
  },
  ideaUnshelveChanges: { key: "git.op.ideaUnshelveChanges", params: (p) => ({ name: subjectOf(p) }) },
  deleteIdeaShelf: { key: "git.op.deleteIdeaShelf", params: (p) => ({ name: subjectOf(p) }) },
  importPatches: { key: "git.op.importPatches", params: (p) => ({ name: subjectOf(p) }) },
  checkoutCommit: { key: "git.op.checkoutCommit", params: (p) => ({ hash: shortHash(p) }) },
  cherryPick: { key: "git.op.cherryPick", params: (p) => ({ hash: shortHash(p) }) },
  cherryPickAction: {
    key: "git.op.cherryPickAction",
    variant: "action",
    variants: ["continue", "skip", "abort"],
  },
  cherryPickFileChanges: {
    key: "git.op.cherryPickFileChanges",
    params: (p) => ({ file: fileOf(p), hash: shortHash(p) }),
  },
  createTag: {
    key: "git.op.createTag",
    params: (p) => ({ tag: stringOf(p, "tagName", "name"), hash: shortHash(p) }),
  },
  resetToCommit: {
    key: "git.op.resetToCommit",
    variant: "mode",
    variants: ["mixed", "soft", "hard"],
    params: (p) => ({ hash: shortHash(p) }),
  },
  revertCommit: { key: "git.op.revertCommit", params: (p) => ({ hash: shortHash(p) }) },
  revertFileChanges: {
    key: "git.op.revertFileChanges",
    params: (p) => ({ file: fileOf(p), hash: shortHash(p) }),
  },
  dropCommit: { key: "git.op.dropCommit", params: (p) => ({ hash: shortHash(p) }) },
  acceptOurs: { key: "git.op.acceptOurs", params: (p) => ({ file: fileOf(p) }) },
  acceptTheirs: { key: "git.op.acceptTheirs", params: (p) => ({ file: fileOf(p) }) },
  saveMergedContent: { key: "git.op.saveMergedContent", params: (p) => ({ file: fileOf(p) }) },
  setFavorite: {
    key: "git.op.setFavorite",
    keyFor: (p) => (p.favorite === false ? "git.op.unsetFavorite" : "git.op.setFavorite"),
    params: (p) => ({ ref: stringOf(p, "name") }),
  },
  // Not a write: the conflict dialog reads a file's two sides before it chooses one.
  getFileVersions: { key: "git.op.getFileVersions", params: (p) => ({ file: fileOf(p) }) },
};

/** The key naming a running command, and the params its words interpolate. */
export function gitOperationDescriptor(
  command: string,
  params: Record<string, unknown> = {},
): { key: string; params: TranslationParams } {
  const rule = RULES[command];
  if (!rule) return { key: "git.op.running", params: {} };
  const suffix = variantSuffix(rule, params);
  const key = rule.keyFor
    ? rule.keyFor(params)
    : suffix && rule.variants?.includes(suffix)
      ? `${rule.key}.${suffix}`
      : rule.key;
  return { key, params: rule.params ? rule.params(params) : {} };
}

function variantSuffix(rule: GitOperationRule, params: Record<string, unknown>): string | null {
  if (!rule.variant) return null;
  const value = params[rule.variant];
  if (typeof value === "boolean") return value ? rule.variant : null;
  if (typeof value === "string") return value;
  return null;
}

/** A running operation in the reader's words: `Pushing the branch main`. */
export function describeGitOperation(
  translate: Translate,
  command: string,
  params: Record<string, unknown> = {},
  hint?: GitOperationHint,
): string {
  if (hint?.key) return translate(hint.key, hint.params ?? {});
  const descriptor = gitOperationDescriptor(command, params);
  return translate(descriptor.key, descriptor.params);
}

/**
 * Keys a **view** passes as a `GitOperationHint`, for the operations the command
 * name cannot speak: a tag is deleted through `deleteBranch`, and an AI merge's
 * verification level is the reader's word, not a git parameter. Listed here so the
 * locale test checks their words the same way it checks the table's.
 */
export const GIT_OPERATION_HINT_KEYS: readonly string[] = [
  "git.op.deleteTag",
  "git.op.mergeBranchForAgent",
  "git.op.rebaseBranchForAgent",
  "git.op.checkoutAndRebaseBranchForAgent",
  "git.op.removeWorktree",
];

/**
 * Every message key this module can ask for, the variants included.
 * `lib/git/operation-labels.test.mjs` reads it against all three locale packs,
 * so a rule added here cannot ship with English words only.
 */
export function gitOperationMessageKeys(): string[] {
  const keys = new Set<string>(["git.op.running", ...GIT_OPERATION_HINT_KEYS]);
  for (const rule of Object.values(RULES)) {
    keys.add(rule.key);
    for (const suffix of rule.variants ?? []) keys.add(`${rule.key}.${suffix}`);
  }
  // `keyFor` choices are not derivable from the rule alone; they are listed here.
  keys.add("git.op.shelveFiles");
  keys.add("git.op.unsetFavorite");
  return [...keys].sort();
}

/** The longest news the foot row is given. CSS ellipsizes the row, so this bound only
 *  keeps a runaway stderr from becoming the row's whole content. */
const ERROR_SUMMARY_MAX = 200;

/** The word in git's own answer that says *what* failed. */
const GIT_ERROR_HEAD = /\b(error|fatal|warning):/i;

/** A line that only tells the reader what to do about it. */
const GIT_HINT_LINE = /^hint:/i;

/**
 * The news in git's answer, as one line (2026-12, by request).
 *
 * A refused `git rebase --continue` answers with a wall: git's progress token, the
 * `error:` line, six `hint:` lines about `git add`, `--skip` and `--abort`, and a
 * restatement at the end. Printed whole in the Git view, it filled the branch column in
 * red, so the failure was unreadable *and* it covered the branches the reader was at.
 *
 * The row prints the line that names the failure; the tip prints the wall. Git glues its
 * progress token onto the same line as the error (`Rebasing (1/39)error: could not apply
 * 02cbfce5…`), so the summary starts at the word that says *what* — `error`, `fatal`,
 * `warning` — and not at the token the banner already says better.
 */
export function gitOperationErrorSummary(message: string): string {
  const lines = message
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  const head = lines.find((line) => GIT_ERROR_HEAD.test(line));
  // No `error:` line: the first line that is not a `hint:` (the hints only say what to do
  // about a failure git has already named, and its first words are the news when it has
  // named nothing), and the first line at all when the answer is hints alone.
  const chosen = head
    ?? lines.find((line) => !GIT_HINT_LINE.test(line))
    ?? lines[0];
  const from = head ? GIT_ERROR_HEAD.exec(chosen)!.index : 0;
  const summary = chosen.slice(from).replace(/\s+/g, " ").trim();
  return summary.length > ERROR_SUMMARY_MAX
    ? `${summary.slice(0, ERROR_SUMMARY_MAX - 1).trimEnd()}…`
    : summary;
}
