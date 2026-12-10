import type { OAuthLoginFrame } from "./oauth-login-stream";

/**
 * The sign-in panel's state, built from the frames of
 * `GET /api/auth/login/[provider]` (`lib/oauth-login-stream.ts` is the server's
 * half of the same contract, and `lib/oauth-login-state.test.mjs` pins both).
 */
export type OAuthLoginState =
  | { phase: "idle" }
  | { phase: "connecting" }
  // `message` and `placeholder`: the provider's own paste prompt, when it asks for the
  // redirect with the token the sign-in link already gave. Null means the flow only
  // waits for its callback (a Radius-style browser sign-in), and a pasted value there
  // resolves nothing, so the panel shows no box.
  | { phase: "auth"; url: string; instructions: string | null; token: string; message: string | null; placeholder: string | null }
  | { phase: "device_code"; userCode: string; verificationUri: string; intervalSeconds: number | null; expiresInSeconds: number | null }
  | { phase: "prompt"; message: string; placeholder: string | null; token: string }
  | { phase: "select"; message: string; options: readonly { id: string; label: string }[]; token: string }
  | { phase: "progress"; message: string }
  | { phase: "success" }
  | { phase: "error"; message: string };

/**
 * A provider's notice during sign-in (pi's `info` event), kept apart from the state:
 * it belongs to the sign-in as a whole and outlives the step that follows it. The
 * Google AI Ultra plan's sign-in sends Google's required terms notice, and Google's
 * branding rules want it readable while the user signs in.
 */
export interface OAuthLoginNote {
  message: string;
  links: { url: string; label: string | null }[];
}

export interface OAuthLoginView {
  state: OAuthLoginState;
  notes: OAuthLoginNote[];
  /**
   * The sign-in's own link, kept beside the state. A flow that opens a browser and
   * then asks for the redirect wants both on the screen, and a line of progress can
   * land between them (pi sends one while it waits for the callback), so the link
   * outlives the step that brought it.
   */
  link?: { url: string; instructions: string | null; token: string };
}

/**
 * Every frame the stream sends: the auth events mapped by
 * `lib/oauth-login-stream.ts`, and how the sign-in itself ends.
 */
export type SignInFrame =
  | OAuthLoginFrame
  | { type: "success" }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export const IDLE_OAUTH_LOGIN: OAuthLoginView = { state: { phase: "idle" }, notes: [] };

/** The state a sign-in starts from: the stream is open and the browser is being opened. */
export function connectingOAuthLogin(): OAuthLoginView {
  return { state: { phase: "connecting" }, notes: [] };
}

/**
 * One `EventSource` message as a frame. A message that is not JSON, has no `type`,
 * or is not an object is not a frame: a frame is what the reducer reads, and a body
 * the server did not send must not move the panel.
 */
export function parseSignInFrame(data: string): SignInFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || typeof (value as { type?: unknown }).type !== "string") {
    return null;
  }
  return value as SignInFrame;
}

/**
 * The panel's view after one frame. An unknown frame changes nothing: a stream from a
 * newer server must not leave the panel in a state its controls do not know.
 */
export function applySignInFrame(view: OAuthLoginView, frame: SignInFrame): OAuthLoginView {
  switch (frame.type) {
    case "auth":
      return {
        ...view,
        state: { phase: "auth", url: frame.url, instructions: frame.instructions, token: frame.token, message: null, placeholder: null },
        link: { url: frame.url, instructions: frame.instructions, token: frame.token },
      };
    case "device_code":
      return { ...view, state: { phase: "device_code", userCode: frame.userCode, verificationUri: frame.verificationUri, intervalSeconds: frame.intervalSeconds, expiresInSeconds: frame.expiresInSeconds } };
    case "prompt_request": {
      // The paste box the sign-in link opened: keep the link, take the provider's
      // words. The link is recognised by its token, so a line of progress between
      // the link and the prompt keeps them both on the screen.
      const link = view.link;
      if (link && link.token === frame.token) {
        return { ...view, state: { phase: "auth", url: link.url, instructions: link.instructions, token: link.token, message: frame.message, placeholder: frame.placeholder } };
      }
      return { ...view, state: { phase: "prompt", message: frame.message, placeholder: frame.placeholder, token: frame.token } };
    }
    case "select_request":
      return { ...view, state: { phase: "select", message: frame.message, options: frame.options, token: frame.token } };
    case "info":
      // A notice of its own: the steps that follow never replace it, and a repeat of
      // the same line is shown once.
      if (view.notes.some((note) => note.message === frame.message && sameLinks(note.links, frame.links))) return view;
      return { ...view, notes: [...view.notes, { message: frame.message, links: frame.links.map((link) => ({ ...link })) }] };
    case "progress":
      return { ...view, state: { phase: "progress", message: frame.message } };
    case "success":
      return { state: { phase: "success" }, notes: [] };
    case "error":
      // The notice stays readable beside the failure: a sign-in refused for the plan's
      // terms is answered by the terms. So does the link: a user who signed in the
      // browser and was refused wants to see where they were sent.
      return { ...view, state: { phase: "error", message: frame.message } };
    case "cancelled":
      return { state: { phase: "idle" }, notes: [] };
    default:
      return view;
  }
}

function sameLinks(a: readonly { url: string; label: string | null }[], b: readonly { url: string; label: string | null }[]): boolean {
  return a.length === b.length && a.every((link, index) => link.url === b[index].url && link.label === b[index].label);
}

/** True when the panel shows the paste box: only flows that ask for a pasted value get one. */
export function oauthLoginPasting(state: OAuthLoginState): boolean {
  return state.phase === "prompt" || (state.phase === "auth" && state.message !== null);
}

/** A notice is readable for the whole sign-in, and gone once it is over. */
export function oauthLoginNotesVisible(view: OAuthLoginView): boolean {
  return view.notes.length > 0 && view.state.phase !== "idle" && view.state.phase !== "success";
}

/** True while a sign-in is running and its Cancel button should answer. */
export function oauthLoginWorking(state: OAuthLoginState): boolean {
  switch (state.phase) {
    case "connecting":
    case "progress":
    case "auth":
    case "device_code":
    case "prompt":
    case "select":
      return true;
    default:
      return false;
  }
}
