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

/** The evaluator's reason is a log line and a sentence in a prompt: a paragraph is long enough, a transcript is not. */
const MAX_REASON_CHARS = 600;
/** The instruction is the payload of the worker's prompt, so it is long by design. */
const MAX_INSTRUCTION_CHARS = 20_000;
/** Prose the evaluator wrote, kept whole as its instruction. */
const MAX_PROSE_CHARS = 20_000;

/** The coordinator understands two words about the run; anything else is "no request". */
export function readSupervisorIntervention(value: unknown): "stop_run" | "none" {
  return value === "stop_run" ? "stop_run" : "none";
}

function readText(value: unknown, maxChars: number): string {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, maxChars) : "";
}

/**
 * The first balanced JSON object in the text whose shape is a decision, or null.
 *
 * `indexOf("{")` to `lastIndexOf("}")` is the shape that broke: an evaluator that quotes `{ ... }` in its
 * prose, adds a closing sentence after the object, or prints two fenced attempts yields a slice that is
 * not JSON, and the whole answer was lost. A brace scan keeps the string state, so a brace inside a
 * string cannot open an object, and each candidate is accepted only when it carries a `decision` key —
 * the first object with a decision is the answer, and a JSON-looking quote in prose is skipped.
 */
export function findDecisionObject(text: string): Record<string, unknown> | null {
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
            return value as Record<string, unknown>;
          }
        } catch {
          // Not JSON: keep scanning. An evaluator that prints a fenced attempt, then a clean one, reaches
          // the clean one; an unterminated object reaches the next `{`, and prose reaches null.
        }
        break;
      }
    }
  }
  return null;
}

/** The evaluator's first sentence, which is what a log line and a prompt can carry. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const stop = flat.search(/[.!?](\s|$)/);
  const sentence = stop > 0 ? flat.slice(0, stop + 1) : flat;
  return sentence.slice(0, MAX_REASON_CHARS);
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
      // CONTINUE is the whole answer, and the veto that protects a long command: nothing is built, sent
      // or ended. The evaluator used to have a prompt built out of its note and pushed into a healthy
      // conversation, which is a supervisor talking over a worker that needs nothing.
      return { kind: "continue", note: readText(value.note, 2_000) };
    }
    if (decision === "BLOCKED") {
      const reason = readText(value.reason, MAX_REASON_CHARS)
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
    // A decision word the contract does not know is not a verdict. It used to be reported as a blocker
    // with the default instruction, which is the same loss: the evaluator's own paragraph, discarded.
  }
  if (trimmed) {
    return {
      kind: "blocked",
      reason: firstSentence(trimmed),
      instruction: trimmed.slice(0, MAX_PROSE_CHARS),
      intervention: proseAsksToStop(trimmed) ? "stop_run" : "none",
    };
  }
  // No answer is not a blocker. As a `blocked` verdict this ended a locked run and pushed boilerplate at a
  // worker whose evaluator had written nothing yet — a missing answer is an absence of evidence, so the
  // coordinator acts on none of it.
  return { kind: "none", reason: "The evaluator printed no answer." };
}
