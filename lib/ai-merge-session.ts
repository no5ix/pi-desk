/**
 * Starting the session that finishes an `AI Merge`.
 *
 * The merge is in the working tree when this runs: `MERGE_HEAD` is on disk and
 * the conflicted paths are unstaged. So the session is not a nicety — the
 * repository is in a state that has an owner, and the one thing that must never
 * happen is the user being told a session started when none did.
 *
 * The composer's auto-prompt was that thing. It set a pending prompt on a
 * *hypothetical* new session and handed it to the composer, and everything that
 * makes a composer prompt work had to be true at that moment: a new-session view
 * that survived the shell's own state churn, a model the composer had resolved,
 * a draft that had not stolen the field. Any of those failing left no session, no
 * error, and a merge in progress with nobody named to finish it.
 *
 * So the session is created on the server, through the app's own API, in two
 * steps the API is built for:
 *
 * 1. `type: "ensure_session"` builds the runtime in the project's cwd and answers
 *    with pi's real session id. This is where a real failure answers — no model,
 *    no credentials, a cwd that is gone — and the caller reports it in words,
 *    naming the mid-merge state it leaves behind.
 * 2. The prompt is sent to that id. It is not awaited: a merge resolution is a
 *    long run, and the page follows it over the session's own event stream. A
 *    prompt the server refused (`prompt_rejected`) is reported, not swallowed.
 *
 * The tool loadout is the full preset, not the composer's: a chat-only session
 * has no shell, so it can read a conflict and change nothing.
 */
import { PRESET_FULL } from "./tool-presets";
import { errorMessage } from "./errors";
import { fetchWithDeadline } from "./fetch-timeout";

/** Creating the runtime is a short server call; the browser's stream budget is the risk. */
const ENSURE_SESSION_TIMEOUT_MS = 20_000;
/** A push crosses a network: a hung remote is a refused push, not a page that waits. */
const GIT_PUSH_TIMEOUT_MS = 120_000;

export type AiMergeSessionResult =
  | { ok: true; sessionId: string }
  | { ok: false; message: string };

/** `prompt_rejected` and friends: the session exists, the prompt did not start. */
export type AiMergePromptResult =
  | { ok: true }
  | { ok: false; message: string };

interface NewSessionResponse {
  sessionId?: string;
  error?: string;
  code?: string;
}

/**
 * Create the session in `cwd` and return pi's id. Never throws: the caller is a
 * notice, and a notice is written in the app's words with the repository state
 * that goes with it.
 */
export async function createAiMergeSession(cwd: string): Promise<AiMergeSessionResult> {
  try {
    const response = await fetchWithDeadline(
      "/api/agent/new",
      ENSURE_SESSION_TIMEOUT_MS,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, type: "ensure_session", toolNames: PRESET_FULL }),
      },
    );
    const body = (await response.json().catch(() => ({}) as unknown)) as NewSessionResponse;
    if (!response.ok || !body.sessionId) {
      return { ok: false, message: body.error || `The server refused the session (HTTP ${response.status})` };
    }
    return { ok: true, sessionId: body.sessionId };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/**
 * Push the target branch after a clean `AI Merge`, through the app's own Git
 * endpoint (the same command the branch menu's `Push` runs, so the remote, the
 * upstream and the credentials are the repository's, not this module's).
 *
 * Resolves with null on success and git's sentence on failure: a merge that is
 * in the tree and not on the remote is a half-finished operation, and the shell
 * has to say both facts — never "done" over a refused push.
 */
export async function pushMergedBranch(cwd: string, branch: string): Promise<string | null> {
  if (!branch || branch === "HEAD") {
    return "The branch is not checked out, so there is nothing to push.";
  }
  try {
    const response = await fetchWithDeadline(
      "/api/git/execute",
      GIT_PUSH_TIMEOUT_MS,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, command: "pushBranch", params: { branch } }),
      },
    );
    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: { message?: string } }
      | null;
    if (response.ok && payload?.ok) return null;
    return payload?.error?.message || `Git did not answer (HTTP ${response.status}).`;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * Hand the merge prompt to a session. Resolves when the **server accepts** it;
 * the run itself is watched in the session's own view, so this is not awaited to
 * the end of the merge.
 */
export async function sendAiMergePrompt(
  sessionId: string,
  prompt: string,
  onRejected: (message: string) => void = () => {},
): Promise<AiMergePromptResult> {
  try {
    const response = await fetch(`/api/agent/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "prompt", message: prompt }),
    });
    const body = (await response.json().catch(() => ({}) as unknown)) as {
      error?: string;
      code?: string;
      accepted?: boolean;
    };
    if (!response.ok || body.error) {
      const message = body.error || `HTTP ${response.status}`;
      onRejected(message);
      return { ok: false, message };
    }
    return { ok: true };
  } catch (error) {
    // The request died in the browser (the page navigated, the stream budget
    // starved it). The session exists and the merge is mid-flight; the user has
    // to be told the prompt is not in it, because the session will sit idle.
    const message = errorMessage(error);
    onRejected(message);
    return { ok: false, message };
  }
}
