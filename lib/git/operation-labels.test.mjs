// A git operation's words, and the rule that every operation has them.
//
// Reported: while the Git view ran an operation, the row at its bottom printed
// the pressed menu item's label (`Push it`, `Fetch its remote`), which a second
// later reads as a fact about the repository — and the operations whose call site
// passed no label at all (a conflict accept, a shelf apply, a pin) printed
// nothing. The fix is one table (`lib/git/operation-labels.ts`) and one funnel
// (`useGitMutation`), so this suite is the part a reviewer cannot eyeball:
//
//   * every command the **server** lists as a mutation has in-progress words, so
//     a command added there cannot run invisibly;
//   * those words exist in all three locale packs with the same placeholders, so
//     a new rule cannot ship English-only;
//   * the words are progressive — `-ing` in English, `正在` in Chinese — because
//     the row is read while git works, not after it;
//   * the subject travels: `Pushing the branch main`, a force push, a hard reset,
//     a rollback of two files, a cherry-pick's short hash.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import {
  describeGitOperation,
  gitOperationDescriptor,
  gitOperationMessageKeys,
  GIT_OPERATION_HINT_KEYS,
} from "./operation-labels.ts";
import { withRunningMark } from "./running-label.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { translateMessage } = await jiti.import("../i18n/format.ts");
const { getLocalePlugin, getSupportedLocales } = await jiti.import("../i18n/registry.ts");

const messages = Object.fromEntries(
  getSupportedLocales().map((id) => [id, getLocalePlugin(id).messages]),
);
const translate = (locale) => (key, params) => translateMessage(locale, key, messages, params ?? {});
const en = translate("en");

/** The server's own list of the commands that change a repository. */
async function mutationCommands() {
  const source = await readFile(new URL("./commands.ts", import.meta.url), "utf8");
  const start = source.indexOf("const MUTATION_SCOPES");
  assert.ok(start > 0, "lib/git/commands.ts keeps its MUTATION_SCOPES table");
  const block = source.slice(start, source.indexOf("};", start));
  return [...block.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*): "/gm)].map((match) => match[1]);
}

const placeholders = (message) => [...new Set([...message.matchAll(/\{([\w.-]+)\}/g)].map((m) => m[1]))].sort();

test("every mutating command the server knows has in-progress words", async () => {
  const commands = await mutationCommands();
  assert.ok(commands.length >= 45, `the server's mutation list is read (got ${commands.length})`);
  for (const command of commands) {
    const { key } = gitOperationDescriptor(command, {});
    assert.notEqual(key, "git.op.running", `${command} names itself: the status row cannot go silent while it runs`);
    assert.ok(messages.en[key], `${command} → ${key} has English words`);
  }
});

test("the words exist in all three locales, with the same placeholders", () => {
  const keys = gitOperationMessageKeys();
  assert.ok(keys.length >= 60, `the table's keys are enumerated (got ${keys.length})`);
  for (const locale of getSupportedLocales()) {
    for (const key of keys) {
      const value = messages[locale][key];
      assert.ok(value, `${locale}.${key} has words`);
      assert.deepEqual(
        placeholders(value),
        placeholders(messages.en[key]),
        `${locale}.${key} interpolates what English does`,
      );
      // Keys this table owns stay plain sentences, so `withRunningMark` adds the one
      // mark. `gitPanel.fetchRunning` is the reused exception: the panel's fetch
      // sentence predates this table and already trails off in all three locales.
      if (key.startsWith("git.op.")) {
        assert.ok(!value.trimEnd().endsWith("…"), `${locale}.${key} leaves the ellipsis to withRunningMark`);
      }
    }
  }
  for (const key of GIT_OPERATION_HINT_KEYS) {
    assert.ok(keys.includes(key), `${key} is a hint key the views pass, and it is in the enumerated list`);
    for (const locale of getSupportedLocales()) assert.ok(messages[locale][key], `${locale}.${key} has words`);
  }
});

test("the words are progressive, because the row is read while git works", () => {
  for (const key of gitOperationMessageKeys()) {
    const english = messages.en[key];
    assert.match(english, /(?:^|\s)[A-Za-z-]*ing\b/, `en.${key} says "underway": ${english}`);
    assert.match(messages["zh-CN"][key], /^正在/, `zh-CN.${key} says 正在: ${messages["zh-CN"][key]}`);
    assert.match(messages["zh-TW"][key], /^正在/, `zh-TW.${key} says 正在: ${messages["zh-TW"][key]}`);
  }
});

test("the subject travels: the reader sees which branch, file, commit", () => {
  assert.equal(describeGitOperation(en, "pushBranch", { branch: "main" }), "Pushing the branch main");
  assert.equal(
    describeGitOperation(en, "pushBranch", { branch: "main", force: true }),
    "Force-pushing the branch main",
    "a force push says so: it is the press the reader needs to see in the row",
  );
  assert.equal(describeGitOperation(en, "pullBranch", { branch: "main" }), "Pulling main");
  assert.equal(
    describeGitOperation(en, "checkoutBranch", { branch: "feat/x" }),
    "Checking out feat/x",
  );
  assert.equal(
    describeGitOperation(en, "stageFile", { filePath: "components/GitPanel.tsx" }),
    "Staging components/GitPanel.tsx",
  );
  assert.equal(
    describeGitOperation(en, "rollbackFiles", { filePaths: ["a.ts", "b.ts"] }),
    "Rolling back 2 files",
    "a bulk press counts, so the row does not promise one file for ten",
  );
  assert.equal(
    describeGitOperation(en, "commitChanges", { selections: [{}, {}, {}] }),
    "Committing 3 files",
  );
  assert.equal(
    describeGitOperation(en, "resetToCommit", { hash: "0123456789abcdef0123", mode: "hard" }),
    "Resetting to 0123456 and discarding the files",
    "the mode is the whole danger of a reset, and the hash is short like the log shows it",
  );
  assert.equal(describeGitOperation(en, "cherryPick", { hash: "abcdef0123" }), "Cherry-picking abcdef0");
  assert.equal(describeGitOperation(en, "rebaseAction", { action: "abort" }), "Aborting the rebase");
  assert.equal(describeGitOperation(en, "mergeAction", { action: "continue" }), "Finishing the merge");
  assert.equal(describeGitOperation(en, "setFavorite", { name: "main", favorite: true }), "Pinning main");
  assert.equal(describeGitOperation(en, "setFavorite", { name: "main", favorite: false }), "Unpinning main");
  assert.equal(
    describeGitOperation(en, "shelveChanges", { message: "notes" }),
    "Shelving the changes",
    "the toolbar's shelf takes the whole working tree",
  );
  assert.equal(
    describeGitOperation(en, "shelveChanges", { message: "notes", filePaths: ["a.ts", "b.ts"] }),
    "Shelving 2 files",
  );
});

test("a caller names the operation when the command name cannot", () => {
  assert.equal(
    describeGitOperation(en, "deleteBranch", { branch: "v1.2", force: true }, {
      key: "git.op.deleteTag",
      params: { tag: "v1.2" },
    }),
    "Deleting the tag v1.2",
    "a tag is deleted through `deleteBranch`; the row knows which one it is",
  );
  assert.match(
    describeGitOperation(en, "mergeBranchForAgent", { branch: "refs/remotes/origin/x" }, {
      key: "git.op.mergeBranchForAgent",
      params: { branch: "origin/x", level: "Significant" },
    }),
    /^Merging origin\/x.*Significant/,
    "the AI merge names its branch and the level the reader pressed",
  );
});

test("an unknown command is not a silent row", () => {
  assert.equal(describeGitOperation(en, "somethingNew", {}), "Running a git operation");
  assert.equal(withRunningMark(describeGitOperation(en, "somethingNew", {})), "Running a git operation…");
});

test("the row's own mark lands once, including on the panel's fetch", () => {
  // The header's read-again is the panel's own operation, and its translation
  // already trails off in all three locales; `withRunningMark` must not add a tail.
  const fetchLabel = describeGitOperation(en, "fetchAll", {});
  assert.ok(fetchLabel.startsWith("Fetching the remotes"), fetchLabel);
  assert.equal(withRunningMark(fetchLabel), "Fetching the remotes…");
  for (const locale of getSupportedLocales()) {
    const label = withRunningMark(describeGitOperation(translate(locale), "fetchAll", {}));
    assert.ok(!/……|\.\.\./.test(label), `${locale}: one mark, never two (${label})`);
  }
  assert.equal(withRunningMark(describeGitOperation(en, "pushBranch", { branch: "main" })), "Pushing the branch main…");
});

test("every key the table can produce is enumerated", () => {
  const keys = gitOperationMessageKeys();
  // The variants a params value selects are the easy ones to forget in a locale.
  for (const key of [
    "git.op.pushBranch", "git.op.pushBranch.force",
    "git.op.resetToCommit.mixed", "git.op.resetToCommit.soft", "git.op.resetToCommit.hard",
    "git.op.rebaseAction.continue", "git.op.rebaseAction.skip", "git.op.rebaseAction.abort",
    "git.op.mergeAction.continue", "git.op.mergeAction.abort",
    "git.op.cherryPickAction.continue", "git.op.cherryPickAction.skip", "git.op.cherryPickAction.abort",
    "git.op.shelveFiles", "git.op.unsetFavorite", "git.op.deleteTag",
  ]) {
    assert.ok(keys.includes(key), `${key} is enumerated, so the locale test sees it`);
  }
  assert.ok(new Set(keys).size === keys.length, "the enumerated list has no duplicate");
});
