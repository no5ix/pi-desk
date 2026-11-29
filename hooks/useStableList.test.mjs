import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The hook is compiled the way the other hook tests compile their subject: the
// annotations go, React's useRef is handed in, and the reference stability is
// measured in plain Node without a renderer.
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const tmpDir = join(root, ".tmp-useStableList");

const compile = () => readFileSync(join(root, "hooks/useStableList.ts"), "utf8")
  .replace(/import\s*\{[^}]*\}\s*from\s*"react";/, "")
  .replace(/useRef<T\[\]>\(\[\]\)/g, "useRef([])")
  .replace(/<T>/g, "")
  .replace(/:\s*readonly T\[\]/g, "")
  .replace(/:\s*T\[\]/g, "")
  .replace(/:\s*boolean/g, "");

let loadIndex = 0;
const load = async () => {
  mkdirSync(tmpDir, { recursive: true });
  const file = join(tmpDir, `useStableList-${loadIndex++}.mjs`);
  writeFileSync(file, `const useRef = globalThis.__useRef;\n${compile()}`);
  return import(pathToFileURL(file).href);
};

/** One ref slot per "component", so a sequence of renders shares it. */
const renderCycle = () => {
  const box = { current: undefined };
  globalThis.__useRef = (initial) => {
    if (box.current === undefined) box.current = initial;
    return box;
  };
  return () => box.current;
};

test("isSameList compares content and order", async () => {
  renderCycle();
  const { isSameList } = await load();
  assert.equal(isSameList([], []), true);
  assert.equal(isSameList(["a", "b"], ["a", "b"]), true);
  assert.equal(isSameList(["a", "b"], ["b", "a"]), false, "the order is part of the list");
  assert.equal(isSameList(["a"], ["a", "b"]), false);
  assert.equal(isSameList(["a", "b"], ["a"]), false);
});

test("useStableList keeps one reference while the contents are unchanged", async () => {
  const kept = renderCycle();
  const { useStableList } = await load();

  const first = useStableList(["/repo/a", "/repo/b"]);
  assert.deepEqual(first, ["/repo/a", "/repo/b"]);

  // A render that rebuilt the same projects: a new array, the same content.
  const second = useStableList(["/repo/a", "/repo/b"]);
  assert.equal(second, first, "the same projects keep one array, so an effect keyed on it stays asleep");

  // A project joins: the list is reported again.
  const third = useStableList(["/repo/a", "/repo/b", "/repo/c"]);
  assert.notEqual(third, first);
  assert.deepEqual(third, ["/repo/a", "/repo/b", "/repo/c"]);

  // What the hook hands out is its own copy, so a caller that mutates the list
  // it built cannot move the kept one.
  const input = ["/repo/x"];
  const reported = useStableList(input);
  input.push("/mutated");
  assert.notEqual(reported, input, "the kept list is not the caller's array");
  assert.deepEqual(kept(), ["/repo/x"], "mutating the caller's array leaves the kept list alone");
});

test.after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
