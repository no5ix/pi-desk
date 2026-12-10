import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";

/**
 * One frame of a sign-in stream, as the browser's `EventSource` receives it.
 * `lib/oauth-login-state.ts` is the browser's half of the same contract.
 */
export type OAuthLoginFrame =
  | { type: "auth"; url: string; instructions: string | null; token: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds: number | null;
      expiresInSeconds: number | null;
    }
  | { type: "prompt_request"; message: string; placeholder: string | null; token: string }
  | { type: "select_request"; message: string; options: readonly { id: string; label: string }[]; token: string }
  // A provider's own notice (pi's `info` auth event), with its links. Unlike `progress`
  // it is meant to stay readable through the steps that follow it: the Google AI Ultra
  // plan's sign-in sends Google's required terms notice between the sign-in link and
  // its paste prompt, and as `progress` the paste prompt replaced it at once.
  | { type: "info"; message: string; links: { url: string; label: string | null }[] }
  | { type: "progress"; message: string };

/** pi's auth event as the frame this sign-in's stream sends for it. */
export function authEventFrame(event: AuthEvent, manualToken: () => string): OAuthLoginFrame {
  switch (event.type) {
    case "auth_url":
      // The paste box a browser sign-in may ask for reuses this token, so the panel
      // keeps the link and adds the box when the provider asks (pi opens the link
      // from a handler, where a popup is often blocked).
      return { type: "auth", url: event.url, instructions: event.instructions ?? null, token: manualToken() };
    case "device_code":
      return {
        type: "device_code",
        userCode: event.userCode,
        verificationUri: event.verificationUri,
        intervalSeconds: event.intervalSeconds ?? null,
        expiresInSeconds: event.expiresInSeconds ?? null,
      };
    case "info":
      return {
        type: "info",
        message: event.message,
        links: (event.links ?? []).map((link) => ({ url: link.url, label: link.label ?? null })),
      };
    default:
      return { type: "progress", message: event.message };
  }
}

/**
 * The frame for what a sign-in asks the user for. A `manual_code` prompt reuses the
 * sign-in link's handshake token (the panel keeps the link and adds the box); a
 * `select` or a free-text prompt gets a token of its own.
 */
export function promptFrame(prompt: AuthPrompt, token: string): OAuthLoginFrame {
  if (prompt.type === "select") {
    return { type: "select_request", message: prompt.message, options: prompt.options, token };
  }
  return { type: "prompt_request", message: prompt.message, placeholder: prompt.placeholder ?? null, token };
}

/** True when a prompt takes the value the browser pastes into the sign-in link's box. */
export function promptReusesSignInToken(prompt: AuthPrompt): boolean {
  return prompt.type === "manual_code";
}
