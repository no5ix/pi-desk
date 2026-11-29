import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// "Open File" in a build with no native dialog: the browser has to ask the device for a
// file, and the answer is not a path. What the app can do with what comes back has
// edges, and every one of them is measured here, because the browser's own sheet cannot
// be driven from a test and the code around it can.
//
//  - the two sheets, and which browser has which: `showOpenFilePicker` (desktop Chrome,
//    Edge, Android Chrome) hands back a handle that can write the file where it lives;
//    `<input type="file">` (iPhone, iPad, Safari, Firefox) hands back bytes only, so
//    saving that document is a copy, and the app has to say so;
//  - a dismissed sheet is not a failure, and the field that was added for the ask is
//    taken out again;
//  - a picked file is not necessarily text, and not necessarily small: a 40 MB log and a
//    PNG are refused by name, with a reason the composer can put into a sentence, and the
//    size cap is the size a save is allowed to write.

const jiti = createJiti(import.meta.url, { alias: { "@": new URL("..", import.meta.url).pathname } });
const browserOpen = await jiti.import("./browser-file-open.ts");
const { MAX_WRITE_SIZE } = await jiti.import("./file-write.ts");

/** The smallest thing that behaves like the `File` the picker hands over. */
function fakeFile({ name = "notes.md", size, text, throws = false }) {
  return {
    name,
    size: size ?? (text ? text.length : 0),
    async text() {
      if (throws) throw new Error("the file was moved");
      return text ?? "";
    },
  };
}

/** A page, as much of one as the module touches: one element, one body. */
function shimDom() {
  const made = [];
  const previous = { document: globalThis.document, window: globalThis.window };
  const body = {
    appended: [],
    appendChild(node) {
      this.appended.push(node);
      return node;
    },
    removeChild(node) {
      this.appended = this.appended.filter((item) => item !== node);
      return node;
    },
  };
  globalThis.document = {
    body,
    createElement(tag) {
      const listeners = new Map();
      const input = {
        tag,
        type: "",
        multiple: false,
        accept: "",
        style: {},
        files: null,
        removed: false,
        clicked: 0,
        addEventListener(type, handler) {
          listeners.set(type, handler);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        click() {
          input.clicked += 1;
        },
        remove() {
          input.removed = true;
          globalThis.document.body.removeChild(input);
        },
        emit(type) {
          listeners.get(type)?.();
        },
        listeners,
      };
      made.push(input);
      return input;
    },
  };
  return {
    made,
    restore() {
      globalThis.document = previous.document;
      globalThis.window = previous.window;
    },
  };
}

test("the size a browser-opened file may reach is the size a save may write", () => {
  assert.ok(browserOpen.MAX_BROWSER_OPEN_BYTES > 0);
  assert.ok(
    browserOpen.MAX_BROWSER_OPEN_BYTES <= MAX_WRITE_SIZE,
    `the open cap (${browserOpen.MAX_BROWSER_OPEN_BYTES}) fits inside the write cap (${MAX_WRITE_SIZE})`,
  );
});

test("a dismissed sheet is a backing out, not a failure", () => {
  assert.equal(browserOpen.isOpenCancel(new DOMException("User cancelled", "AbortError")), true);
  assert.equal(browserOpen.isOpenCancel(new DOMException("Blocked", "NotAllowedError")), true);
  assert.equal(browserOpen.isOpenCancel(new TypeError("no picker here")), false);
  assert.equal(browserOpen.isOpenCancel("AbortError"), false, "a string is not the platform's cancel");
  assert.equal(browserOpen.isOpenCancel(null), false);
});

test("the OS sheet is only where the browser has one", () => {
  const previousWindow = globalThis.window;
  globalThis.window = {};
  assert.equal(browserOpen.supportsNativeOpenDialog(), false, "a page without the picker cannot use it");
  globalThis.window = { showOpenFilePicker: () => Promise.resolve([]) };
  assert.equal(browserOpen.supportsNativeOpenDialog(), true, "the File System Access API is the sheet");
  globalThis.window = previousWindow;
});

test("the OS sheet hands back bytes and the way back to them", async () => {
  const picked = fakeFile({ name: "notes.md", text: "# Notes\n" });
  const handle = { name: "notes.md", async getFile() { return picked; } };
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    showOpenFilePicker: (options) => {
      calls.push(options);
      return Promise.resolve([handle]);
    },
  };
  const result = await browserOpen.pickFileWithNativeDialog();
  assert.deepEqual(calls.map((call) => call.multiple), [false], "one file at a time");
  assert.equal(result.file, picked);
  assert.equal(result.handle, handle, "the handle is kept: it is how the file is saved back");
  globalThis.window = previousWindow;

  const previousWindow2 = globalThis.window;
  globalThis.window = { showOpenFilePicker: () => Promise.reject(new DOMException("cancelled", "AbortError")) };
  await assert.rejects(() => browserOpen.pickFileWithNativeDialog(), /cancelled/, "the cancel reaches the caller, which reads it as a backing out");
  globalThis.window = previousWindow2;
});

test("the standard field is added for the ask and taken away after it", async () => {
  const dom = shimDom();
  const picked = fakeFile({ name: "photo.png", text: "not a photo" });
  const opened = browserOpen.pickFileWithInputField({ accept: "text/*" });
  const input = dom.made.at(-1);
  assert.equal(input.tag, "input");
  assert.equal(input.type, "file");
  assert.equal(input.multiple, false, "one file, because the row opens one file");
  assert.equal(input.accept, "text/*");
  assert.ok(input.clicked >= 1, "the field was clicked, which is what opens the device's sheet");
  assert.ok(dom.made.length >= 1 && globalThis.document.body.appended.includes(input), "and it was put in the page");

  input.files = [picked];
  input.emit("change");
  const result = await opened;
  assert.equal(result.file, picked);
  assert.equal(result.handle, null, "a field pick has no way back: saving it is a copy, and the app says so");
  assert.equal(input.removed, true, "the field is out of the page again");
  assert.equal(input.listeners.has("change"), false, "and its listeners are off it");
  dom.restore();
});

test("a dismissed field with the cancel event resolves to nothing opened", async () => {
  const dom = shimDom();
  const opened = browserOpen.pickFileWithInputField();
  const input = dom.made.at(-1);
  input.emit("cancel");
  assert.equal(await opened, null, "a backing out opens nothing and fails nothing");
  assert.equal(input.removed, true);
  dom.restore();
});

test("the pick falls back to the field where the OS sheet is missing", async () => {
  const dom = shimDom();
  const previousWindow = globalThis.window;
  globalThis.window = {};
  const opened = browserOpen.pickBrowserFile();
  const input = dom.made.at(-1);
  assert.equal(input.type, "file", "iPhone, iPad, Safari and Firefox get the field, which is the sheet they have");
  input.files = [fakeFile({ name: "a.ts", text: "export const a = 1;\n" })];
  input.emit("change");
  assert.ok((await opened).file.name === "a.ts");
  globalThis.window = previousWindow;
  dom.restore();
});

test("a picked file is read as text, and the refusals are named", async () => {
  assert.deepEqual(
    await browserOpen.readBrowserFileAsText(fakeFile({ text: "hello\n" })),
    { text: "hello\n" },
    "a text file arrives as its text",
  );

  const huge = await browserOpen.readBrowserFileAsText(fakeFile({ name: "log.txt", size: browserOpen.MAX_BROWSER_OPEN_BYTES + 1, text: "" }));
  assert.deepEqual(huge, { failure: "too-large" }, "a 40 MB log is not a document this editor opens");

  const binary = await browserOpen.readBrowserFileAsText(fakeFile({ name: "bin.png", text: "PNG\u0000\u0001" }));
  assert.deepEqual(binary, { failure: "binary" }, "bytes with a NUL are not text");

  const moved = await browserOpen.readBrowserFileAsText(fakeFile({ throws: true }));
  assert.deepEqual(moved, { failure: "unreadable" }, "a file moved between the sheet and the read is named, not guessed");
});

test("a picked file always has a name to show", () => {
  assert.equal(browserOpen.pickedFileName(fakeFile({ name: "  notes.md  " })), "notes.md");
  assert.equal(browserOpen.pickedFileName(fakeFile({ name: "   " })), "untitled.txt");
  assert.equal(browserOpen.pickedFileName({}), "untitled.txt", "a file with no name at all still gets a label");
});
