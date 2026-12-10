import assert from "node:assert/strict";
import test from "node:test";
import { formatJsonDocument } from "./json-format.ts";

test("formats strict JSON using the requested indentation", () => {
  assert.equal(
    formatJsonDocument('{"name":"pi-desk","nested":{"enabled":true}}', "  "),
    '{\n  "name": "pi-desk",\n  "nested": {\n    "enabled": true\n  }\n}',
  );
});

test("formats arrays and empty containers", () => {
  assert.equal(
    formatJsonDocument('{"items":[1,{"ok":true},[]],"empty":{}}', "  "),
    '{\n  "items": [\n    1,\n    {\n      "ok": true\n    },\n    []\n  ],\n  "empty": {}\n}',
  );
});

test("preserves scalar source text, including large integers and escaped strings", () => {
  const source = '{"id":900719925474099312345,"value":1.2300e+09,"text":"\\u0061"}';
  assert.equal(
    formatJsonDocument(source, "  "),
    '{\n  "id": 900719925474099312345,\n  "value": 1.2300e+09,\n  "text": "\\u0061"\n}',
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
  for (const source of [
    '{"a":',
    '{ // comment\n "a": 1 }',
    '{"a":1,}',
    '[1,]',
    '{"a" 1}',
    '"unterminated',
    '01',
    'true false',
  ]) {
    assert.equal(formatJsonDocument(source, "  "), null, source);
  }
});
