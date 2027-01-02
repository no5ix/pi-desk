import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./native-theme.css", import.meta.url), "utf8");

function rule(selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `missing CSS rule: ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open > start && close > open, `malformed CSS rule: ${selector}`);
  return css.slice(open + 1, close);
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
