import type { SupervisorEvaluationResult } from "./agent-supervisor.ts";

/**
 * The supervisor evaluator's decision contract, parsed out of whatever the evaluator model printed.
 *
 * Kept apart from `lib/rpc-manager.ts` for two reasons. The rules here are the whole interface between a
 * read-only judge and the coordinator, so they are worth testing without starting an AgentSession; and a
 * model's output is not a format. The evaluator is told to print exactly one JSON object and it often
 * does — and often does not: it wraps the object in prose, adds a sentence after it, puts braces in the
 * text it quotes, or answers in plain paragraphs that are a perfectly good instruction. Each of those
 * cases used to produce the same result: the coordinator substituted
 * `SUPERVISOR_BLOCKED_DEFAULT_INSTRUCTION`, and the worker was sent boilerplate while the evaluator's
 * real paragraph sat in its own session. Measured on a real run: the evaluator wrote a precise
 * instruction about the aborted `sleep 900` call, the parser reported "no valid JSON decision", and the
 * prompt the worker received said *"The evaluator's read of why this needed intervention: The evaluator
 * returned no valid JSON decision."*
 *
 * So the rule is: **take the JSON when it is there, and take the prose when it is not.** A decision the
 * coordinator can act on is never replaced by a generic sentence when the evaluator wrote something.
 */

/**
 * The rule that shapes this file, and the reason there is no default instruction in it any more:
 * **the instruction the worker is sent is the evaluator's own words, and the coordinator invents none.**
 * A generic paragraph handed to the worker in the evaluator's place is the report "the prompt provided by
 * the evaluator is different from the prompt sent by the coordinator": the worker obeys text nobody
 * inspected its transcript for, and the evaluator's real paragraph stays in its own session unread.
 *
 * So a verdict is what the evaluator wrote, and **an answer that is not there is not a verdict**: it is
 * `kind: "none"`, which sends the worker nothing and ends nothing. Measured on a real run: the
 * coordinator read the evaluator's transcript 0.1s after opening the session, found no answer, reported
 * `The evaluator printed no answer.` as a *blocker*, ended the worker's command and sent the default
 * instruction — while the evaluator's real BLOCKED verdict with its own prompt landed two and a half
 * minutes later, unread. Reading the answer at all is the evaluator's run's job (`lib/supervisor-evaluator-run.ts`);
 * this file only says what an answer means.
 */

/**
 * The evaluator's reason is a log line and a sentence in a prompt: a paragraph is long enough, a
 * transcript is not.
 *
 * Measured on a real BLOCKED verdict: 637 characters. The old bound was 600, so the coordinator shipped
 * the worker a sentence that ended `…the worker has no instruc` — an instruction with no end, and no sign
 * to the reader that the verdict had more to say. The bound therefore sits above what a real verdict
 * writes, and a cut past it is always marked.
 */
const MAX_REASON_CHARS = 1_600;
/** The instruction is the payload of the worker's prompt, so it is long by design. */
const MAX_INSTRUCTION_CHARS = 20_000;
/** Prose the evaluator wrote, kept whole as its instruction. */
const MAX_PROSE_CHARS = 20_000;

/**
 * What a cut leaves at its tail.
 *
 * A silent `slice` is the bug this marker exists for: the text stopped mid-word and read as the whole
 * verdict. The evaluator's own session holds everything it wrote, so the reader of a marked sentence is
 * at least told they are holding less than that.
 */
const TRUNCATION_MARKER = " […]";
/** How much of the window a sentence end must fill before it is worth taking in place of the full text. */
const MIN_SENTENCE_CUT_RATIO = 0.6;

/** The coordinator understands two words about the run; anything else is "no request". */
export function readSupervisorIntervention(value: unknown): "stop_run" | "none" {
  return value === "stop_run" ? "stop_run" : "none";
}

function readText(value: unknown, maxChars: number): string {
  return typeof value === "string" && value.trim() ? boundText(value.trim(), maxChars) : "";
}

/**
 * Cut text that outgrows `maxChars` where a reader can tell it was cut.
 *
 * The order is the point: a **sentence end** inside the window is the best boundary, because the reader
 * loses whole clauses and every sentence they do get says something; failing that, a **word end**, so the
 * last word stays whole; a hard cut only for a single token longer than the window. A cut below
 * `MIN_SENTENCE_CUT_RATIO` is not taken — throwing away most of the verdict for tidiness is the worse
 * loss — and every shape carries `TRUNCATION_MARKER`, so a partial answer never reads as a complete one.
 */
function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - TRUNCATION_MARKER.length);
  const window = text.slice(0, budget);
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const char = window[index];
    if (char !== "." && char !== "!" && char !== "?") continue;
    const next = window[index + 1];
    if (next !== undefined && !/\s/.test(next)) continue;
    const end = index + 1;
    if (end >= Math.floor(budget * MIN_SENTENCE_CUT_RATIO)) return `${window.slice(0, end)}${TRUNCATION_MARKER}`;
    break;
  }
  let cut = budget;
  for (let index = budget - 1; index >= 0; index -= 1) {
    if (/\s/.test(window[index] ?? "")) { cut = index; break; }
  }
  return `${window.slice(0, cut)}${TRUNCATION_MARKER}`;
}

/**
 * The **last** balanced JSON object in the text whose shape is a decision, or null.
 *
 * `indexOf("{")` to `lastIndexOf("}")` is the shape that broke: an evaluator that quotes `{ ... }` in its
 * prose, adds a closing sentence after the object, or prints two fenced attempts yields a slice that is
 * not JSON, and the whole answer was lost. A brace scan keeps the string state, so a brace inside a
 * string cannot open an object, and each candidate is accepted only when it carries a `decision` key.
 *
 * The answer is the **last** candidate, not the first. The judge reads the worker's transcript and quotes
 * its evidence, and a worker transcript that ends on a decision JSON — the very shape this supervisor
 * teaches workers to print — puts a complete, valid decision object **inside** the judge's evidence.
 * The first-object scan parsed that quote as the verdict: a worker that prints
 * `{"decision":"CONTINUE"}` suppresses its own supervision, and the coordinator records "the evaluator
 * determined that no intervention is needed" for a judgement nobody made. The brief asks the judge to
 * answer last — its own verdict is what closes the reply — so the last decision-shaped object is the
 * verdict, and quoted evidence can only ever precede it.
 */
export function findDecisionObject(text: string): Record<string, unknown> | null {
  let verdict: Record<string, unknown> | null = null;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth > 0) continue;
        const candidate = text.slice(start, index + 1);
        try {
          const value = JSON.parse(candidate) as unknown;
          if (value && typeof value === "object" && !Array.isArray(value)
            && typeof (value as { decision?: unknown }).decision === "string") {
            // The scan moves on and keeps the newest decision; a fenced draft followed by the
            // clean answer lands on the clean one, exactly as the first-match shape promised.
            verdict = value as Record<string, unknown>;
          }
        } catch {
          // Not JSON: keep scanning. An evaluator that prints a fenced attempt, then a clean one, reaches
          // the clean one; an unterminated object reaches the next `{`, and prose reaches null.
        }
        break;
      }
    }
  }
  return verdict;
}

/** The evaluator's first sentence, which is what a log line and a prompt can carry. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const stop = flat.search(/[.!?](\s|$)/);
  const sentence = stop > 0 ? flat.slice(0, stop + 1) : flat;
  // An answer with no object and one enormous first sentence used to be cut mid-word by a bare `slice`.
  return boundText(sentence, MAX_REASON_CHARS);
}

/** A paragraph that asks in the coordinator's own words for the run to be released. */
function proseAsksToStop(text: string): boolean {
  return /\bstop_run\b|\b(stop|end|abort|kill|release)s? the run\b|locks? (the|this) (run|session|worker)|unbounded .*(lock|stop|terminat)|no timeout/i
    .test(text);
}

/**
 * Parse the evaluator's answer.
 *
 * A `{"decision":"CONTINUE"}` object means the worker needs nothing (and nothing is sent, nothing is
 * ended). A `{"decision":"BLOCKED", …}` object carries the reason and the advice, in `prompt` (the field
 * the brief asks for) or `instruction` / `advice` (the words a model reaches for when it forgets the
 * brief). Anything else the evaluator wrote is **its prose, kept as its instruction** — an answer in
 * paragraphs is a readable verdict, and the coordinator has no business inventing a generic one over it.
 *
 * `instruction` is `null` when the evaluator confirmed a blocker and named no next step. That is a verdict
 * about the run, not an instruction, so the coordinator acts on the verdict (a locked run is still a
 * locked run) and says in the worker's prompt that the evaluator wrote no advice — it never writes advice
 * and attributes it to the evaluator. An empty answer is `{ kind: "none" }`: no verdict, nothing sent,
 * nothing ended.
 *
 * `intervention` is the evaluator's request about the run; the coordinator's own gates decide whether a
 * run is ended, so a prose verdict that plainly describes a locked run asks for the stop in words the
 * scan recognises, and a prose verdict that does not, asks for nothing.
 */
export function parseSupervisorEvaluation(text: string): SupervisorEvaluationResult {
  const trimmed = text.trim();
  const value = findDecisionObject(trimmed);
  if (value) {
    const decision = (value.decision as string).trim().toUpperCase();
    if (decision === "CONTINUE") {
      // CONTINUE is report-only: it may create a notice, but it never creates worker-directed communication.
      // Ignore even a stray prompt field so it cannot accidentally reach the worker.
      return { kind: "continue", note: readText(value.note, 2_000), instruction: null };
    }
    if (decision === "BLOCKED") {
      // "note" is the public assessment field; "reason" remains a backwards-compatible alias.
      const reason = readText(value.note, MAX_REASON_CHARS)
        || readText(value.reason, MAX_REASON_CHARS)
        || "The evaluator confirmed the worker is blocked, without naming the input it needs.";
      // `null`, never a sentence of the coordinator's: an instruction the evaluator did not write is not
      // sent, and the prompt the coordinator builds says so in its own words.
      const instruction = readText(value.prompt ?? value.instruction ?? value.advice, MAX_INSTRUCTION_CHARS);
      return {
        kind: "blocked",
        reason,
        instruction: instruction || null,
        intervention: readSupervisorIntervention(value.intervention),
      };
    }
    return { kind: "none", reason: `The evaluator returned an unknown decision: ${String(value.decision)}.` };
  }
  if (trimmed) {
    return {
      kind: "blocked",
      reason: firstSentence(trimmed),
      instruction: boundText(trimmed, MAX_PROSE_CHARS),
      intervention: proseAsksToStop(trimmed) ? "stop_run" : "none",
      structured: false,
    };
  }
  // No answer is not a blocker. As a `blocked` verdict this ended a locked run and pushed boilerplate at a
  // worker whose evaluator had written nothing yet — a missing answer is an absence of evidence, so the
  // coordinator acts on none of it.
  return { kind: "none", reason: "The evaluator printed no answer." };
}
