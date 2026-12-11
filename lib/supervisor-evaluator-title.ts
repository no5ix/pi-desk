/**
 * The evaluator row's title, including the rows written before the app named it shorter.
 *
 * The evaluator's sidebar row is titled at its birth (`lib/rpc-manager.ts`): `Evaluator · blocked` /
 * `Evaluator · stalled`, because its first message is the whole inspection brief and a sidebar of those
 * is unreadable. The name it shipped with first was `Supervisor evaluator · blocked`, and the name lives
 * in the session file: a row the reader already has keeps the words pi wrote into it.
 *
 * So the display name is normalised on the way out — the file is never rewritten for it. One prefix,
 * exact, on the trigger suffix the app itself wrote: a name the user typed (a renamed row, a session
 * that happens to begin with those words and carries no trigger) is left exactly as it is.
 */
export const EVALUATOR_ROW_TITLE_PREFIX = "Evaluator · ";
const LEGACY_EVALUATOR_ROW_PREFIX = "Supervisor evaluator · ";

/** A legacy evaluator row's name as the app names it now; every other name untouched. */
export function normalizeEvaluatorRowName(name: string | undefined): string | undefined {
  if (!name || !name.startsWith(LEGACY_EVALUATOR_ROW_PREFIX)) return name;
  const trigger = name.slice(LEGACY_EVALUATOR_ROW_PREFIX.length).trim();
  return trigger ? `${EVALUATOR_ROW_TITLE_PREFIX}${trigger}` : "Evaluator";
}
