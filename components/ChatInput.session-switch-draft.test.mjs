// The composer's draft key moves for two different reasons, and they must not share a
// branch: a NEW-SESSION PROMOTION (the page's own "new:<id>:<cwd>" key becoming the session
// the send just opened) legitimately carries the in-flight send's record to the new key;
// a CONVERSATION SWITCH (the reader clicks another session while a send is in flight) must
// leave the record under its own key. Carrying it across a switch is the measured leak:
// the departed prompt's words painted over the switched-to conversation's composer, and
// the reload-recovery effect finished the send in a conversation the reader never chose
// (the prompt appeared in the other session's composer on a fast session switch).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");

function effectBody() {
  const start = source.indexOf("  useEffect(() => {\n    const previousDraftKey = draftKeyRef.current;");
  assert.ok(start >= 0, "the draft-key-change effect not found");
  const end = source.indexOf("  }, [draftKey, setHashQuery]);", start);
  assert.ok(end > start, "the draft-key-change effect has no end");
  return source.slice(start, end);
}

test("an in-flight send's record follows only the page's own promotion, never a switch", () => {
  const effect = effectBody();
  assert.match(effect, /const promotesOwnPage = \/\^new:\/\.test\(previousDraftKey\);/,
    "the promotion is recognised by the new-session key, not by a timestamp");
  assert.match(effect, /if \(pendingInFlight && draftKey && promotesOwnPage\) rekeyStoredDraft\(previousDraftKey, draftKey, previousDraft\);/,
    "only a promotion rekeys the record to the new key; the switch writes it back under its own key");
  assert.match(effect, /if \(\/\^new:\/\.test\(previousDraftKey \|\| ""\)\) \{\s*draftKeyRef\.current = draftKey;\s*return;/,
    "the promotion keeps the visible composition and the transaction; the switch falls through to the repaint");
});

test("the switch ends the in-flight transaction on the departing composer", () => {
  const effect = effectBody();
  assert.match(effect, /pendingSubmissionInFlightRef\.current = false;/,
    "the switch abandons the transaction so the departed send's pipeline cannot touch the new page");
  assert.match(effect, /pendingSubmissionDraftRef\.current = null;/);
  assert.match(effect, /submissionGenerationRef\.current \+= 1;/,
    "the generation bump is what refuses the departed send's queued clear/copy steps");
  assert.match(effect, /draftAttachmentRestoreGenerationRef\.current \+= 1;/,
    "a late IndexedDB attachment answer for the departed record cannot repaint the new page");
});
