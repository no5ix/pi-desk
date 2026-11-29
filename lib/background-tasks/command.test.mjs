import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { bgTasksCommandOpensPanel, isBgTasksExtensionCommand } = await jiti.import("./command.ts");

/**
 * `/bg-tasks` in the composer.
 *
 * The extension's command opens its task manager, which is a terminal component; the app has that
 * surface as the header's card. Typing `/bg-tasks` used to send the message and draw the
 * extension's component as text lines in the chat, which is what the card replaced. The command is
 * taken only where the extension owns it, so a prompt template, a skill, or another extension's
 * command of the same name keeps the behaviour its owner expects.
 */

const NPM = {
  name: "bg-tasks",
  source: "extension",
  sourceInfo: { path: "/repo/node_modules/pi-background-tasks/extensions/index.js", source: "npm:pi-background-tasks@0.9.0" },
};
const GIT = {
  name: "bg-tasks",
  source: "extension",
  sourceInfo: { path: "/Users/lynx/.pi/agent/git/github.com/example/pi-background-tasks/extensions/index.js", source: "github.com/example/pi-background-tasks@main" },
};

test("the extension's /bg-tasks opens the app's card", () => {
  assert.equal(isBgTasksExtensionCommand(NPM), true, "an npm install names the package in source");
  assert.equal(isBgTasksExtensionCommand(GIT), true, "a git install names it in the path");
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", [NPM]), true, "the command the user types");
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks 01a227a5", [NPM]), true, "and the form with a task id: the card opens on the project's list, the task is in it");
  assert.equal(bgTasksCommandOpensPanel("  /bg-tasks  ", [GIT]), true, "surrounding space is the composer's, not the command's");
});

test("a command the extension does not own is left to its owner", () => {
  // pi expands a prompt template when no extension command has the name; the app must not
  // pre-empt the expansion with a card.
  const template = { name: "bg-tasks", source: "prompt", sourceInfo: { path: "/repo/.pi/prompts/bg-tasks.md", source: "project" } };
  assert.equal(isBgTasksExtensionCommand(template), false, "a prompt template is not the extension");
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", [template]), false, "and its message is sent as before");

  const skill = { name: "skill:bg-tasks", source: "skill", sourceInfo: { path: "/repo/.pi/skills/bg-tasks/SKILL.md", source: "project" } };
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", [skill]), false, "a skill is `/skill:bg-tasks`, not `/bg-tasks`");

  // Another extension's command of the same name: its manager is its own, and pi runs it.
  const other = { name: "bg-tasks", source: "extension", sourceInfo: { path: "/repo/node_modules/other/tasks.js", source: "npm:other@1.0.0" } };
  assert.equal(isBgTasksExtensionCommand(other), false, "the card is the card of the extension that publishes to it");
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", [other]), false, "so its command is sent to it");

  // The extension is not installed: the card has no numbers to show, and a card opened on nothing
  // is a worse answer than the message the model sees.
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", []), false, "no extension, no card");
});

test("the name is read the way pi reads it", () => {
  const names = ["/bg-tasks-manager", "/bg-tasksx"];
  for (const message of names) {
    assert.equal(bgTasksCommandOpensPanel(message, [NPM]), false, `${message} is a different command`);
  }
  // Several extensions registering `bg-tasks`: pi renames them `bg-tasks:1`, `bg-tasks:2`, and a
  // bare `/bg-tasks` runs no handler at all, so the card is the only answer it can have.
  const renamed = { name: "bg-tasks:1", source: "extension", sourceInfo: NPM.sourceInfo };
  assert.equal(isBgTasksExtensionCommand(renamed), true, "a renamed entry is the same extension's command");
  assert.equal(bgTasksCommandOpensPanel("/bg-tasks", [renamed]), true, "and the bare name answers to the card");
});
