import assert from "node:assert/strict";
import test from "node:test";

import {
  checkReplacementTarget,
  compileQuery,
  expandReplacement,
  fileMatchesFilter,
  findMatches,
  fingerprint,
  globToRegExp,
  indexLines,
  parseGlobField,
  preserveCase,
  replaceMatches,
} from "./text-search.ts";

const compiled = (options) => {
  const query = compileQuery(options);
  assert.ok(query.ok, `the query compiles: ${query.ok ? "" : query.message}`);
  return query;
};

const hits = (text, options) => {
  const result = findMatches(text, compiled(options));
  return result.matches.map((match) => ({ line: match.line, column: match.column, text: match.matchText }));
};

test("a literal query finds its own characters, ignoring case by default", () => {
  assert.deepEqual(hits("a Cat cat CAT", { query: "cat" }), [
    { line: 1, column: 3, text: "Cat" },
    { line: 1, column: 7, text: "cat" },
    { line: 1, column: 11, text: "CAT" },
  ]);
  assert.deepEqual(hits("a Cat cat", { query: "cat", caseSensitive: true }), [
    { line: 1, column: 7, text: "cat" },
  ]);
});

test("a literal query is not a pattern", () => {
  // The reader typed these characters. A search for `a.*b` that matches `aXXb` is
  // a regex mode result in a literal search, and the reader cannot see the
  // difference in the field.
  assert.deepEqual(hits("a.*b aXXb", { query: "a.*b" }), [{ line: 1, column: 1, text: "a.*b" }]);
  assert.deepEqual(hits("a+b ++", { query: "a+" }), [{ line: 1, column: 1, text: "a+" }]);
  assert.deepEqual(hits("price: $5 (USD)", { query: "$5 (" }), [{ line: 1, column: 8, text: "$5 (" }]);
});

test("a query with a newline finds it in LF and CRLF files alike", () => {
  const text = "one\ntwo\r\nthree\n";
  assert.deepEqual(hits(text, { query: "two\nthree" }), [{ line: 2, column: 1, text: "two\r\nthree" }]);
  assert.deepEqual(hits("one\ntwo\n", { query: "one\ntwo" }), [{ line: 1, column: 1, text: "one\ntwo" }]);
});

test("whole word will not cut a word in half, in any script", () => {
  assert.deepEqual(hits("category cat cat! _cat cat_", { query: "cat", wholeWord: true }), [
    { line: 1, column: 10, text: "cat" },
    { line: 1, column: 14, text: "cat" },
  ]);
  // `_cat` and `cat_` are one word each: `_` is a word character, as every editor
  // and compiler says, so neither is a whole `cat`.
  assert.equal(hits("foo_bar cat", { query: "foo", wholeWord: true }).length, 0);
  assert.equal(hits("cat_", { query: "cat", wholeWord: true }).length, 0);
  // A Cyrillic word boundary, the reason the class is Unicode-aware.
  assert.deepEqual(hits("кошка кошкa", { query: "кошк", wholeWord: true }).length, 0);
  assert.deepEqual(hits("кошка, кошка", { query: "кошка", wholeWord: true }).length, 2);
});

test("regex mode obeys the query's own leading flags", () => {
  assert.deepEqual(hits("Aa Aa", { query: "(?i)aa", regex: true }), [
    { line: 1, column: 1, text: "Aa" },
    { line: 1, column: 4, text: "Aa" },
  ]);
  // `(?m)` makes `^` the start of a line, which is how a search finds every
  // declaration at the start of a line.
  assert.deepEqual(hits("a\nconst x = 1\nb\nconst y = 2\n", { query: "(?m)^const", regex: true }), [
    { line: 2, column: 1, text: "const" },
    { line: 4, column: 1, text: "const" },
  ]);
  assert.deepEqual(hits("a|b", { query: "(?i)A\\|B", regex: true }), [{ line: 1, column: 1, text: "a|b" }]);
});

test("a broken regex is a sentence, and the extended flag is refused by name", () => {
  const broken = compileQuery({ query: "a{2,1}", regex: true });
  assert.equal(broken.ok, false);
  assert.ok(broken.ok === false && broken.reason === "invalid-regex");
  const extended = compileQuery({ query: "(?x)a b", regex: true });
  assert.ok(!extended.ok && extended.reason === "invalid-regex" && /no JavaScript equivalent/.test(extended.message),
    "a flag that silently does nothing is worse than one that is refused");
  assert.ok(!compileQuery({ query: "" }).ok);
  assert.ok(!compileQuery({ query: "x".repeat(3000) }).ok);
});

test("one glob dialect for the include and exclude fields", () => {
  const bare = globToRegExp("*.ts");
  assert.ok(bare.test("a.ts"));
  assert.ok(bare.test("src/deep/deep/a.ts"), "a bare name means the file's name at any depth");
  assert.ok(!bare.test("a.tsx"));

  const anchored = globToRegExp("src/*.ts");
  assert.ok(anchored.test("src/a.ts"));
  assert.ok(!anchored.test("src/nested/a.ts"), "`*` does not cross a folder");
  assert.ok(!anchored.test("lib/a.ts"));

  const deep = globToRegExp("src/**/*.test.ts");
  assert.ok(deep.test("src/a.test.ts"), "`**/` matches zero folders too");
  assert.ok(deep.test("src/a/b/c.test.ts"));
  assert.ok(!deep.test("src/a.test.jsx"));

  const choice = globToRegExp("*.{ts,tsx}");
  assert.ok(choice.test("x.ts") && choice.test("y.tsx") && !choice.test("z.js"));
  assert.ok(globToRegExp("**/node_modules/**").test("a/node_modules/pkg/i.js"));
  assert.ok(globToRegExp("README*").test("README"));
});

test("the include and exclude fields select files", () => {
  const filter = { include: parseGlobField("*.ts, src/**"), exclude: parseGlobField("**/*.test.ts\nnode_modules/") };
  assert.ok(fileMatchesFilter("a.ts", filter));
  assert.ok(fileMatchesFilter("src/deep/a.ts", filter));
  assert.ok(!fileMatchesFilter("a.test.ts", filter), "exclude wins over include");
  assert.ok(!fileMatchesFilter("node_modules/pkg/a.ts", filter));
  assert.ok(!fileMatchesFilter("a.tsx", filter), "include means only what it names");
  // An empty include is every file; a lone `*` is the field's own nothing-to-do.
  assert.ok(fileMatchesFilter("deep/a.bin", { include: parseGlobField("*"), exclude: [] }));
  assert.deepEqual(parseGlobField("  , ,, "), []);
});

test("a match carries the line, the column, and the row the panel will show", () => {
  const text = "alpha\nconst beta = 1;\ngamma\n";
  const matches = findMatches(text, compiled({ query: "beta" })).matches;
  assert.equal(matches.length, 1);
  assert.deepEqual({ line: matches[0].line, column: matches[0].column, text: matches[0].matchText }, {
    line: 2, column: 7, text: "beta",
  });
  assert.equal(matches[0].preview, "const beta = 1;");
  assert.equal(matches[0].previewColumn, 7);
  assert.equal(matches[0].start, text.indexOf("beta"));
  assert.equal(matches[0].end, matches[0].start + 4);
});

test("a row from a long line keeps the match in view", () => {
  const text = `${"x".repeat(400)}needle${"y".repeat(400)}`;
  const matches = findMatches(text, compiled({ query: "needle" })).matches;
  assert.equal(matches.length, 1);
  const preview = matches[0].preview;
  assert.ok(preview.length <= 240, `the row is a row, not the line (${preview.length})`);
  assert.ok(preview.includes("needle"), "and the row shows the thing that matched");
  assert.ok(matches[0].previewColumn > 0 && matches[0].previewColumn <= preview.length, "the highlight lands inside the row");
});

test("a file's results stop at a limit and say they stopped", () => {
  const text = "a\n".repeat(500);
  const result = findMatches(text, compiled({ query: "a" }), { limit: 20 });
  assert.equal(result.matches.length, 20);
  assert.ok(result.truncated, "the panel can say \"showing the first 20\" truthfully");
  assert.equal(findMatches("a", compiled({ query: "a" }), { limit: 20 }).truncated, false);
});

test("a zero-width pattern does not spin, and a read cut is honoured", () => {
  const anchor = findMatches("ab\ncd\n", compiled({ query: "(?m)^", regex: true }));
  assert.equal(anchor.matches.length, 0, "a zero-width hit is not a match the reader can select");
  const text = "aaa needle";
  const cut = findMatches(text, compiled({ query: "needle" }), { byteLimit: 5 });
  assert.equal(cut.matches.length, 0);
  assert.ok(cut.truncated, "the search says it did not see the whole text");
});

test("line numbering counts characters, and ignores the \\r of a CRLF file", () => {
  const index = indexLines("one\r\ntwo\r\n");
  assert.equal(index.lineCount, 3);
  assert.equal(index.lineText(2), "two");
  const matches = findMatches("one\r\ntwo two\r\n", compiled({ query: "two" })).matches;
  assert.deepEqual(matches.map((match) => [match.line, match.column]), [[2, 1], [2, 5]]);
});

test("a replacement template writes what the reader meant", () => {
  const re = /(\w+)\s(\w+)/gu;
  const match = re.exec("alpha beta");
  assert.equal(expandReplacement("$2 $1", match), "beta alpha");
  assert.equal(expandReplacement("$&!", match), "alpha beta!");
  assert.equal(expandReplacement("$0", match), "alpha beta");
  assert.equal(expandReplacement("$$1", match), "$1", "a literal dollar, so money can be written");
  assert.equal(expandReplacement("line1\\nline2\\t\\r", match), "line1\nline2\t\r");
  const named = /(?<first>\w)/u.exec("ab");
  assert.equal(expandReplacement("<$<first>>", named), "<a>");
  // A group the search does not have is left as written: a silent empty write
  // hides a typo in the replace field.
  assert.equal(expandReplacement("$3", match), "$3");
});

test("a case-blind search keeps the source's case shape", () => {
  assert.equal(preserveCase("FOO", "bar"), "BAR");
  assert.equal(preserveCase("Foo", "bar"), "Bar");
  assert.equal(preserveCase("foo", "bar"), "bar");
  assert.equal(preserveCase("A", "x"), "X");
  assert.equal(preserveCase("foo-bar", "qux"), "qux", "a mixed word is not a shape");
});

test("replace all: every hit, in order, with its offsets", () => {
  const text = "cat CAT cat\nCat";
  const result = replaceMatches(text, compiled({ query: "cat" }), "dog", { preserveCase: true });
  assert.equal(result.count, 4);
  assert.equal(result.text, "dog DOG dog\nDog");
  assert.deepEqual(result.replacements.map((item) => [item.start, item.text]), [[0, "dog"], [4, "DOG"], [8, "dog"], [12, "Dog"]]);
  // Offsets are the replaced text's? No: they are the source's, which is what the
  // panel names in its row.
  assert.equal(text.slice(result.replacements[0].start, result.replacements[0].end), "cat");
  const one = replaceMatches(text, compiled({ query: "cat" }), "dog", { firstOnly: true });
  assert.equal(one.count, 1);
  assert.equal(one.text, "dog CAT cat\nCat");
});

test("a replacement that is not a group reference is written literally", () => {
  const result = replaceMatches("a-b", compiled({ query: "-" }), "100%");
  assert.equal(result.text, "a100%b");
});

test("the fingerprint moves when a byte moves", () => {
  assert.equal(fingerprint("abc"), fingerprint("abc"));
  assert.notEqual(fingerprint("abc"), fingerprint("abd"));
  assert.notEqual(fingerprint("abc"), fingerprint("abcd"));
});

test("a replacement refuses a file it cannot vouch for", () => {
  const text = "const x = 1;";
  const stamp = fingerprint(text);
  assert.equal(checkReplacementTarget({ currentText: text, expectedFingerprint: stamp }).ok, true);
  assert.equal(checkReplacementTarget({ currentText: "const x = 2;", expectedFingerprint: stamp }).reason, "stale",
    "the file changed on disk after the search: writing over an edit nobody searched is how replace all eats a commit");
  assert.equal(checkReplacementTarget({ currentText: text, expectedFingerprint: stamp, isDirtyInEditor: true }).reason, "dirty",
    "an editor holding unsaved edits of that file wins: the panel does not write under it");
  assert.equal(checkReplacementTarget({ currentText: null, expectedFingerprint: stamp }).reason, "missing");
  assert.equal(checkReplacementTarget({ currentText: "a\0b", expectedFingerprint: fingerprint("a\0b") }).reason, "binary");
});
