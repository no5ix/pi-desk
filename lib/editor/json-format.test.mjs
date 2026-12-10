import assert from "node:assert/strict";
import test from "node:test";
import { formatJsonDocument } from "./json-format.ts";

test("formats strict JSON using the requested indentation", () => {
  assert.equal(
    formatJsonDocument('{"name":"pi-desk","nested":{"enabled":true}}', "  "),
    '{\n  "name": "pi-desk",\n  "nested": {\n    "enabled": true\n  }\n}',
  );
});

test("supports tabs and preserves the document's newline convention", () => {
  assert.equal(
    formatJsonDocument('{"a":1}\r\n', "\t"),
    '{\r\n\t"a": 1\r\n}\r\n',
  );
});

test("preserves a leading BOM and whether a trailing newline exists", () => {
  assert.equal(formatJsonDocument('\uFEFF{"a":1}', "  "), '\uFEFF{\n  "a": 1\n}');
  assert.equal(formatJsonDocument('{"a":1}\n', "  "), '{\n  "a": 1\n}\n');
});

test("returns null for invalid JSON without producing a partial result", () => {
  assert.equal(formatJsonDocument('{"a":', "  "), null);
  assert.equal(formatJsonDocument('{ // comment\n "a": 1 }', "  "), null);
});
