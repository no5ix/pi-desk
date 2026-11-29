import assert from "node:assert/strict";
import test from "node:test";

import { needsPanelRead, panelReadFolderChanged, panelReadSignature } from "./panel-read-rule.ts";

/**
 * The rule behind "the panel keeps what it read".
 *
 * The right sidebar's file list and Git view are kept mounted, so reopening them is a
 * look at the same picture. These are the two cases the reader notices:
 *
 *  - a look (the view was hidden and is shown again) must **not** read,
 *  - a request (another project's folder, the generated-folders switch, the tree's
 *    refresh button) must read.
 */

test("nothing has been read in this mount: the first show reads", () => {
  const asked = { cwd: "/repo", variant: "plain", token: "0:0" };
  assert.equal(needsPanelRead(null, asked), true);
  assert.equal(panelReadFolderChanged(null, "/repo"), true, "and it is a new folder, so the tree starts folded");
});

test("showing a listed view again is a look, not a request", () => {
  const asked = { cwd: "/repo", variant: "plain", token: "0:0" };
  const answered = panelReadSignature(asked);
  assert.equal(needsPanelRead(answered, asked), false, "the same folder, the same switches, no refresh bump: keep the listing");
  assert.equal(panelReadFolderChanged(answered, "/repo"), false);
});

test("a session of a different project is a request, and a new folder", () => {
  const answered = panelReadSignature({ cwd: "/repo", variant: "plain", token: "0:0" });
  const asked = { cwd: "/other-project", variant: "plain", token: "0:0" };
  assert.equal(needsPanelRead(answered, asked), true, "the panel is open on the old project: reading the new one is the point");
  assert.equal(panelReadFolderChanged(answered, "/other-project"), true, "and its folders belong to the old project, so they reset");
});

test("the tree's refresh button is a request, in the same folder", () => {
  const answered = panelReadSignature({ cwd: "/repo", variant: "plain", token: "0:0" });
  const asked = { cwd: "/repo", variant: "plain", token: "0:1" };
  assert.equal(needsPanelRead(answered, asked), true);
  assert.equal(panelReadFolderChanged(answered, "/repo"), false, "the reader's refresh keeps the folders they opened");
});

test("the generated-folders switch changes the answer, so it reads", () => {
  const answered = panelReadSignature({ cwd: "/repo", variant: "plain", token: "0:0" });
  const asked = { cwd: "/repo", variant: "generated", token: "0:0" };
  assert.equal(needsPanelRead(answered, asked), true);
  assert.equal(panelReadFolderChanged(answered, "/repo"), false);
});

test("the folder part survives the paths the app really has", () => {
  for (const cwd of [
    "/repo",
    "/Users/x/My Projects/My App",
    "/tmp/\u4e2d\u6587/\u76ee\u9304",
    "C:\\Users\\x\\repo",
    "",
  ]) {
    const signature = panelReadSignature({ cwd, variant: "plain", token: "0:0" });
    assert.equal(panelReadFolderChanged(signature, cwd), false,
      `${JSON.stringify(cwd)}: reading the same folder again is not a folder change`);
    assert.equal(panelReadSignature({ cwd, variant: "plain", token: "0:0" }), signature, "the signature is stable across renders");
  }
});

test("a path that starts like another folder is not the same folder", () => {
  const answered = panelReadSignature({ cwd: "/repo", variant: "plain", token: "0:0" });
  assert.equal(panelReadFolderChanged(answered, "/repo"), false);
  assert.equal(panelReadFolderChanged(answered, "/repo-copy"), true, "a prefix is not a folder");
});

test("a missing variant or token is its own request", () => {
  const plain = panelReadSignature({ cwd: "/repo" });
  assert.equal(needsPanelRead(plain, { cwd: "/repo" }), false, "the tree's git read asks for the folder and the refresh bump only");
  assert.equal(needsPanelRead(plain, { cwd: "/repo", token: 3 }), true, "a refresh bump reaches the git read too");
});
