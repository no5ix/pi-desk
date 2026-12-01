import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * A synthetic conversation of preview fences, written where the app reads sessions.
 *
 * The point is a controlled count: a conversation with exactly N ```html fences, so
 * the probe can state how much one preview frame costs and whether the frames that
 * scrolled away are given back. Real transcripts mix fences with everything else,
 * the rendered window shows only a slice of them, and no measurement of a real
 * session can separate "N frames" from "N of anything else".
 *
 * The page inside each fence is deliberately tiny: the thing being measured is the
 * frame itself — a document of its own, in an opaque-origin (sandboxed) frame — not
 * the size of the page.
 */
const PREVIEW_PAGE = (index, { scripted = false } = {}) => [
  "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>",
  "body{margin:0;font:13px/1.4 system-ui;display:grid;place-items:center;min-height:140px;background:#f4f6f8}",
  `p{padding:10px 14px;border-radius:8px;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.12)}`,
  "</style></head><body><p>preview ", String(index), "</p>",
  scripted ? "<script>document.body.dataset.ran = '1'<\/script>" : "",
  "</body></html>",
].join("");

/** A diagram of a size a real one is: the SVG it renders is the thing being measured. */
const MERMAID_GRAPH = (index) => {
  const lines = [`graph TD`, `  s${index}[memprobe flow ${index}] --> a${index}[gather]`];
  for (let n = 0; n < 10; n++) lines.push(`  a${index} --> b${index}_${n}[step ${n} of the flow]`);
  for (let n = 0; n < 10; n++) lines.push(`  b${index}_${n} --> c${index}[merge]`);
  lines.push(`  c${index} --> d${index}{decide}`);
  lines.push(`  d${index} -->|yes| e${index}[ship]`);
  lines.push(`  d${index} -->|no| a${index}`);
  return lines.join("\n");
};

/** One turn: a prompt, an answer with one fenced page. */
function turn(entries, index, parentId, options) {
  const fence = options.mermaid ? "mermaid" : "html";
  const body = options.mermaid ? MERMAID_GRAPH(index) : PREVIEW_PAGE(index, options);
  const user = { type: "message", id: hex(8), parentId, timestamp: now(index), message: { role: "user", content: `memprobe preview ${index}: draw a card` } };
  const assistant = {
    type: "message",
    id: hex(8),
    parentId: user.id,
    timestamp: now(index),
    message: {
      role: "assistant",
      content: [
        { type: "text", text: `Page ${index}:\n\n\`\`\`${fence}\n${body}\n\`\`\`\n\nShown above.` },
      ],
      usage: { input: 10, output: 40 },
    },
  };
  entries.push(user, assistant);
  return assistant.id;
}

function hex(n) {
  let out = "";
  while (out.length < n) out += Math.random().toString(16).slice(2);
  return out.slice(0, n);
}

function now(index) {
  return new Date(Date.now() - (1000 - index) * 1000).toISOString();
}

/**
 * Write the fixture session and return what a driver needs: its id, its file, and a
 * word that finds it in the sidebar's prompt search.
 *
 * `cwd` picks the project the session belongs to, because the app only lists sessions
 * whose encoded folder matches a project it knows. `dir` writes the file in a folder
 * of the caller's choosing — an e2e with an isolated agent directory has its own
 * sessions folder, and the scanner reads the session's `cwd` from its header, not from
 * the folder's name.
 *
 * `scriptedAt` names the fences that carry a `<script>`: the app keeps a page that
 * runs code as source until the reader asks for the preview, and the test that the
 * mount rule did not change that rule needs one in the transcript.
 */
export async function writePreviewFixture(count, cwd, { dir: dirOption, scriptedAt = [], mermaidAt = [] } = {}) {
  const id = randomUUID();
  const dir = dirOption ?? join(homedir(), ".pi", "agent", "sessions", `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`);
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `${stamp}_${id}.jsonl`);
  const modelChangeId = hex(8);
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd }),
    JSON.stringify({ type: "model_change", id: modelChangeId, parentId: null, timestamp: now(0), provider: "fixture", modelId: "memprobe" }),
  ];
  const entries = [];
  let parent = modelChangeId;
  for (let index = 1; index <= count; index++) {
    parent = turn(entries, index, parent, {
      scripted: scriptedAt.includes(index),
      mermaid: mermaidAt.includes(index),
    });
  }
  for (const entry of entries) lines.push(JSON.stringify(entry));
  await writeFile(path, `${lines.join("\n")}\n`);
  return {
    id,
    path,
    firstMessage: "memprobe preview 1: draw a card",
    searchWord: "memprobe",
    fences: count,
  };
}

/** A scratch project folder for a fixture, so nothing of the user's is touched. */
export async function fixtureProjectPath() {
  const path = join(tmpdir(), "pi-web-memprobe-project");
  await mkdir(path, { recursive: true });
  return path;
}

export async function removeFixture(path) {
  await rm(path, { force: true });
}
