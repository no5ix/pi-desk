import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./file-fuzzy.ts");
}

test("builds closed file mentions and quotes paths containing spaces", async () => {
  const { buildAtMentionText, buildFileAtMentionsText } = await loadSubject();

  assert.equal(buildAtMentionText("notes/todo.md", false), "notes/todo.md ");
  assert.equal(buildAtMentionText("project files/design brief.md", false), "\"project files/design brief.md\" ");
  assert.equal(
    buildFileAtMentionsText(["notes/todo.md", "project files/design brief.md"]),
    "notes/todo.md \"project files/design brief.md\" ",
  );
});

test("builds line-scoped file mentions", async () => {
  const { buildFileLineMentionText } = await loadSubject();

  assert.equal(buildFileLineMentionText("src/app.ts", 12, 12), "src/app.ts:12 ");
  assert.equal(buildFileLineMentionText("src/app.ts", 18, 12), "src/app.ts:12-18 ");
  assert.equal(
    buildFileLineMentionText("project files/app.ts", 3, 9),
    "\"project files/app.ts\":3-9 ",
  );
  assert.equal(buildFileLineMentionText("src/app.ts", 0, 0), "src/app.ts:1 ");
});

test("inserts completions without the @ and keeps a picked folder open", async () => {
  const { buildAtInsertText, buildAtMentionText, buildFileLineMentionText, extractAtQuery, nextAtQuery } = await loadSubject();

  assert.deepEqual(buildAtInsertText("src/app.ts", false), { text: "src/app.ts ", cursorOffset: 11 });
  assert.deepEqual(buildAtInsertText("src", true), { text: "src/", cursorOffset: 4 });
  assert.deepEqual(buildAtInsertText("my dir", true, true), { text: '"my dir/"', cursorOffset: 8 });
  assert.equal(buildAtMentionText("!date", false), "./!date ");
  assert.equal(buildAtInsertText("/export", false).text, '"/export" ');
  assert.equal(buildFileLineMentionText("/export", 2, 2), '"/export":2 ');

  const token = extractAtQuery("see @src");
  const folder = { before: "see ", inserted: "src/" };
  const picked = nextAtQuery({ ...token, folder }, "see src/", 8);
  assert.equal(picked.start, 4);
  assert.equal(picked.query, "src/");
  assert.equal(nextAtQuery(picked, "see src/ap", 10).query, "src/ap");
  assert.equal(nextAtQuery(picked, "see src/ap ", 11), null);
  assert.equal(nextAtQuery(picked, "see src", 7), null);
  assert.equal(nextAtQuery(null, "see src/", 8), null);
  assert.equal(nextAtQuery(picked, "see src/ @li", 12).query, "li");

  // A quoted folder keeps its token even with the caret past the closing
  // quote, as the textarea's selection settles before the caret moves back.
  const quotedFolder = { before: "", inserted: '"my dir/' };
  const quotedToken = { start: 0, query: "my dir/", quoted: true, folder: quotedFolder };
  assert.equal(nextAtQuery(quotedToken, '"my dir/"', 9).query, "my dir/");
  assert.equal(nextAtQuery(quotedToken, '"my dir/"', 8).query, "my dir/");
});

test("leaves a path containing a double quote unquoted: pi 1.11.0 has no escaping convention", async () => {
  const { buildAtInsertText, buildAtMentionText, buildFileLineMentionText } = await loadSubject();

  // A quote inside a quoted path would close it early; the verbatim path is
  // the only representation pi's tools take as given.
  assert.equal(buildAtMentionText('my "file".txt', false), 'my "file".txt ');
  assert.equal(buildAtMentionText('a"b.txt', false), 'a"b.txt ');
  assert.equal(buildAtMentionText('/ex"port', false), '/ex"port ');
  assert.deepEqual(buildAtInsertText('my "dir"', true, true), { text: 'my "dir"/', cursorOffset: 9 });
  assert.deepEqual(buildAtInsertText('my "file".txt', false), { text: 'my "file".txt ', cursorOffset: 14 });
  assert.equal(buildFileLineMentionText('my "file".txt', 3, 9), 'my "file".txt:3-9 ');
  // Whitespace and command-like paths still quote / rewrite as before.
  assert.equal(buildAtMentionText("my file.txt", false), '"my file.txt" ');
  assert.equal(buildAtMentionText("!date", false), "./!date ");
  assert.equal(buildAtMentionText("/export", false), '"/export" ');
  assert.deepEqual(buildAtInsertText("my dir", true, true), { text: '"my dir/"', cursorOffset: 8 });
});

test("builds session mentions from the visible name", async () => {
  const { buildSessionMentionText } = await loadSubject();

  assert.equal(buildSessionMentionText("Design review"), '#"Design review" ');
  assert.equal(buildSessionMentionText("abc-1"), "#abc-1 ");
});
