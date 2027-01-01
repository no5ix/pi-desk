import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createJiti } from "jiti";

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}
globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
let storage = new MemoryStorage();
Object.defineProperty(window, "localStorage", { configurable: true, get: () => storage });
const useStorage = () => { storage = new MemoryStorage(); };
const stored = (key) => JSON.parse(storage.getItem(`pi-web:draft:${key}`) ?? "null");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const draftStore = await jiti.import("@/lib/draft-store");
const chatWindow = readFileSync(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const chatInput = readFileSync(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
const sessionHook = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
const rpcManager = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8");

test("the durable pending record carries the stable submission id and survives size eviction", () => {
  useStorage();
  const key = "recover-session-1";
  const long = "x".repeat(20000);
  draftStore.setDraft(key, {
    value: long,
    images: [],
    pendingSubmissionFingerprint: "fp-exact-payload",
    pendingSubmissionHasAttachments: false,
    pendingSubmissionId: "sub-1",
  });
  draftStore.flushDraftImmediately(key);
  const record = stored(key);
  assert.ok(record, "a pending record larger than the draft size cap is still kept: losing it loses the prompt");
  assert.equal(record.pendingSubmissionId, "sub-1");
  assert.equal(record.pendingSubmissionFingerprint, "fp-exact-payload");
  assert.ok(!("pendingSubmissionDispatchedAt" in record), "never dispatched carries no boundary stamp");
});

test("the new session's parked mirror carries the pending record across a reload", () => {
  useStorage();
  const composerKey = "new:recover-2:/project";
  const parkedKey = "parked-new:/project";
  const release = draftStore.registerDraftMirror(composerKey, parkedKey);
  try {
    draftStore.setDraft(composerKey, {
      value: "ship it",
      images: [],
      pendingSubmissionFingerprint: "fp",
      pendingSubmissionHasAttachments: false,
      pendingSubmissionId: "sub-2",
      pendingSubmissionTargetSessionId: null,
    });
    draftStore.flushDraftImmediately(composerKey);
    const record = stored(parkedKey);
    assert.ok(record, "the new session's draft is durable through its parked mirror");
    assert.equal(record.pendingSubmissionId, "sub-2");
    assert.equal(record.pendingSubmissionTargetSessionId, null, "a new-session record names no session yet");
  } finally {
    release();
  }
});

test("markPendingSubmissionDispatched stamps only the matching submission", () => {
  useStorage();
  const key = "recover-session-3";
  draftStore.setDraft(key, {
    value: "ship it",
    images: [],
    pendingSubmissionFingerprint: "fp",
    pendingSubmissionHasAttachments: false,
    pendingSubmissionId: "sub-3",
  });
  draftStore.flushDraftImmediately(key);
  assert.equal(draftStore.markPendingSubmissionDispatched(key, "other-sub"), false);
  assert.ok(!("pendingSubmissionDispatchedAt" in stored(key)), "a mismatched id does not stamp");
  assert.equal(draftStore.markPendingSubmissionDispatched(key, "sub-3"), true);
  assert.ok(Number.isFinite(stored(key).pendingSubmissionDispatchedAt), "the dispatch boundary is durable");
  assert.equal(draftStore.markPendingSubmissionDispatched("missing:key", "sub-3"), false);
});

test("the composer offers a recovered record only for a live submission, and resumes it under its own id", () => {
  assert.match(chatInput, /if \(pendingSubmissionInFlightRef\.current\) return null;/,
    "a send this page is already running is not a recovered record");
  assert.match(chatInput, /if \(record\.sendLaterAt !== null && record\.sendLaterAt !== undefined\) return null;/,
    "a Send Later press owns its own recovery (the task store); this path is send-now only");
  assert.match(chatInput, /if \(record\.pendingSubmissionHasAttachments && !pendingSubmissionAttachmentsReadyRef\.current\) return null;/,
    "a record with attachments is not offered for resume before its bytes are back from IndexedDB");
  assert.match(chatInput, /return submitResolvedMessage\(\s*split\.text,\s*restoredImages,\s*\(text, imgs\) => onSend\(text, imgs, "dock", record\.pendingSubmissionId\),\s*true,\s*record\.pendingSubmissionId,\s*\);/,
    "the resumed dispatch reuses the recovered submission id — the RPC's idempotency key — and never re-mints one");
  assert.match(chatInput, /pendingSubmissionDraftRef\.current = null;[\s\S]*?clearSentDraft\(key\);\n\s*clearDeviceCopy\(key\);/,
    "retiring the accepted record clears sent drafts and device copies, not just the record");
});

test("the page reconciles a recovered prompt against the transcript before it dispatches", () => {
  assert.match(chatWindow, /if \(resumedSubmissionKeysRef\.current\.has\(record\.draftKey\)\) return;/,
    "the resume decision is taken once per record: a page never resumes the same submission twice");
  assert.match(chatWindow, /if \(\(session\?\.id \?\? newSessionDraftKey \?\? undefined\) !== record\.draftKey\) return;/,
    "recovery runs only in the composer that owns the record");
  assert.match(chatWindow, /if \(record\.targetSessionId !== null\) \{\s*if \(session\?\.id !== record\.targetSessionId\) return;\s*\} else if \(!isNew \|\| !newSessionCwd\) \{\s*return;\s*\}/,
    "a recovered record resumes only in the conversation it names — never in a conversation opened beside it");
  assert.match(chatWindow, /messages\.some\(\(m\) => m\.role === "user" && userMessageFingerprint\(m\) === record\.fingerprint\)\) \{\s*resumedSubmissionKeysRef\.current\.add\(record\.draftKey\);\s*input\.clearRecoveredPendingSubmission\(\);/,
    "a prompt the transcript already carries was accepted: the record retires and is NEVER dispatched again");
  assert.match(chatWindow, /void input\.resumeRecoveredSubmission\(\);/,
    "a record the transcript does not carry resumes the normal gated sequence — the acknowledged rows on screen stay untouched");
});

test("the entrance gate is armed, answered, and failed with the stable submission id", () => {
  assert.match(sessionHook, /armPromptEntrance\(submissionId\)/,
    "the entrance is armed under the stable submission id — not a content key, not a boolean");
  assert.match(sessionHook, /if \(composerDraftKey\) markPendingSubmissionDispatched\(composerDraftKey, submissionId\);/,
    "the durable record learns the dispatch boundary at the RPC call itself, before the request is sent");
  assert.match(sessionHook, /const clientRunId = submissionId;/,
    "the prompt RPC's idempotency key IS the submission id");
  assert.match(sessionHook, /const submissionId = submissionIdArg \?\? createNoticeId\(\);/,
    "a recovered submission keeps its id; only a fresh press mints one");
  assert.match(chatWindow, /getPromptEntranceRow\(target\.key\)/,
    "the entrance plays on the committed row via the registry, not a selector that guesses a row state has named");
  assert.match(chatWindow, /failPromptEntrance\(target\.generation, new Error\("The prompt entrance ended with its conversation"\)\);/,
    "teardown fails the gate into the send's catch — the durable record stays for the reload");
});

test("the wrapper admits a prompt exactly once per client run id", () => {
  assert.match(rpcManager, /if \(type === "prompt" && clientRunId\) \{\s*const prior = this\.promptAdmissions\.get\(clientRunId\);\s*if \(prior\) \{\s*prior\.at = Date\.now\(\);\s*return prior\.promise;/,
    "a retried prompt with an admitted clientRunId is never dispatched to the agent again — the first run's outcome is the answer");
  assert.match(rpcManager, /const promise = this\.dispatchCommand\(command\);\s*this\.rememberPromptAdmission\(clientRunId, promise\);/,
    "the admission is recorded at dispatch, so a concurrent duplicate joins it");
  assert.match(rpcManager, /promptAdmissions\.delete\(clientRunId\);/,
    "a failed admission is released, so a genuine retry can re-dispatch");
  assert.match(rpcManager, /PROMPT_ADMISSION_TTL_MS/, "the admission ledger is bounded — it never grows for the life of a conversation");
});
