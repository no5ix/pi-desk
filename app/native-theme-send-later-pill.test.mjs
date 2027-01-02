import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./native-theme.css", import.meta.url), "utf8");

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule: ${selector}`);
  return match[1];
}

function declaration(body, property) {
  const match = body.match(new RegExp(`(?:^|\\n)\\s*${property}:\\s*([^;]+);`));
  assert.ok(match, `missing ${property} declaration`);
  return match[1].trim();
}

test("Send Later pill uses the same resting background and border as the Steer control", () => {
  const steer = rule(".composer-queue-button");
  const sendLater = rule(".composer-send-later-pill");

  assert.equal(declaration(sendLater, "background"), declaration(steer, "background"));
  assert.equal(declaration(sendLater, "border"), declaration(steer, "border"));
});

test("Send Later pill uses the same hover background as the Steer control", () => {
  const steer = rule(".composer-queue-button:hover:not(:disabled)");
  const sendLater = rule(".composer-send-later-pill:hover");

  assert.equal(declaration(sendLater, "background"), declaration(steer, "background"));
});
