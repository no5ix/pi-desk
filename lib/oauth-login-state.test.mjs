// @ts-check
/**
 * The sign-in panel's state and the stream's frames, one contract in two files:
 * `app/api/auth/login/[provider]/route.ts` sends what `lib/oauth-login-stream.ts`
 * builds, and the panel shows what `lib/oauth-login-state.ts` reduces. A sign-in
 * is a sequence of steps, so the tests are sequences: what each step leaves on
 * the screen is what a user sees while they sign in.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_OAUTH_LOGIN,
  applySignInFrame,
  connectingOAuthLogin,
  oauthLoginNotesVisible,
  oauthLoginPasting,
  oauthLoginWorking,
  parseSignInFrame,
} from "./oauth-login-state.ts";
import { authEventFrame, promptFrame, promptReusesSignInToken } from "./oauth-login-stream.ts";

const GOOGLE_TERMS = {
  type: "info",
  message: "Google AI Ultra is a paid plan. By continuing you agree to the Google AI terms.",
  links: [{ url: "https://policies.google.com/terms", label: "Google AI terms" }],
};

/** The sign-in Google AI Ultra sends: a notice, a link, progress, a paste prompt, success. */
const googleSignIn = () => {
  let view = connectingOAuthLogin();
  const steps = [];
  const frame = (/** @type {any} */ f) => {
    view = applySignInFrame(view, f);
    steps.push(view);
  };
  frame(GOOGLE_TERMS);
  frame({ type: "auth", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", instructions: null, token: "handshake" });
  frame({ type: "progress", message: "Waiting for the browser sign-in" });
  frame({ type: "prompt_request", message: "Paste the redirect URL", placeholder: "http://localhost:1455/callback?...", token: "handshake" });
  return { get view() { return view; }, steps, finish: () => frame({ type: "success" }) };
};

test("a provider's notice stays readable through the steps of the sign-in", () => {
  const signIn = googleSignIn();
  // Every step keeps the notice, with its link, and the link is https.
  assert.equal(signIn.steps.length, 4);
  for (const view of signIn.steps) {
    assert.equal(view.notes.length, 1, "the terms notice is on the screen");
    assert.equal(view.notes[0].links[0].url, "https://policies.google.com/terms");
    assert.equal(view.notes[0].links[0].label, "Google AI terms");
    assert.ok(oauthLoginNotesVisible(view), "the panel shows it while the sign-in is on screen");
  }
  // The paste prompt arrived on the sign-in link's own token: the link and its box are
  // both on the screen, with the provider's words.
  const state = signIn.view.state;
  assert.equal(state.phase, "auth");
  assert.equal(state.url, "https://accounts.google.com/o/oauth2/v2/auth?x=1");
  assert.equal(state.message, "Paste the redirect URL");
  assert.ok(oauthLoginPasting(signIn.view.state));
  assert.ok(oauthLoginWorking(signIn.view.state));

  signIn.finish();
  assert.deepEqual(signIn.view.state, { phase: "success" });
  assert.equal(signIn.view.notes.length, 0, "a finished sign-in shows no leftover notice");
  assert.equal(oauthLoginWorking(signIn.view.state), false);
});

test("a paste prompt sent after the sign-in link keeps the link; a foreign token is its own prompt", () => {
  const afterLink = applySignInFrame(
    applySignInFrame(IDLE_OAUTH_LOGIN, { type: "auth", url: "https://example.test/authorize", instructions: "Open the link", token: "tok" }),
    { type: "prompt_request", message: "Paste the code", placeholder: "paste", token: "tok" },
  );
  assert.deepEqual(afterLink.state, {
    phase: "auth", url: "https://example.test/authorize", instructions: "Open the link", token: "tok",
    message: "Paste the code", placeholder: "paste",
  });

  // A prompt for a request the panel never saw has no link to sit beside.
  const foreign = applySignInFrame(
    applySignInFrame(IDLE_OAUTH_LOGIN, { type: "auth", url: "https://example.test/authorize", instructions: null, token: "tok" }),
    { type: "prompt_request", message: "Enter the code", placeholder: null, token: "other" },
  );
  assert.deepEqual(foreign.state, { phase: "prompt", message: "Enter the code", placeholder: null, token: "other" });
  assert.ok(oauthLoginPasting(foreign.state));
});

test("a sign-in that only opens a browser gets no paste box", () => {
  const view = applySignInFrame(connectingOAuthLogin(), { type: "auth", url: "https://example.test/authorize", instructions: null, token: "tok" });
  assert.equal(oauthLoginPasting(view.state), false, "nothing to paste: the flow waits for its callback");
  assert.ok(oauthLoginWorking(view.state));
});

test("notices stack, a repeated line is shown once, and links keep their shape", () => {
  let view = connectingOAuthLogin();
  view = applySignInFrame(view, { type: "info", message: "one", links: [] });
  view = applySignInFrame(view, { type: "info", message: "one", links: [] });
  view = applySignInFrame(view, { type: "info", message: "two", links: [{ url: "http://example.test/a", label: null }] });
  assert.deepEqual(view.notes.map((note) => note.message), ["one", "two"]);
  assert.deepEqual(view.notes[1].links, [{ url: "http://example.test/a", label: null }]);
  // The same words with a different link are a different notice.
  view = applySignInFrame(view, { type: "info", message: "one", links: [{ url: "https://example.test/other", label: null }] });
  assert.equal(view.notes.length, 3);
  // The frames are copied, so a later stream write cannot rewrite what is on the screen.
  const links = [{ url: "https://example.test/x", label: "x" }];
  view = applySignInFrame(view, { type: "info", message: "three", links });
  links[0].url = "https://example.test/mutated";
  assert.equal(view.notes[3].links[0].url, "https://example.test/x");
});

test("a failure leaves the notice readable, and a cancel clears the panel", () => {
  let view = applySignInFrame(connectingOAuthLogin(), GOOGLE_TERMS);
  view = applySignInFrame(view, { type: "error", message: "The plan was not found for this account" });
  assert.deepEqual(view.state, { phase: "error", message: "The plan was not found for this account" });
  assert.equal(view.notes.length, 1, "the terms answer the refusal");
  assert.ok(oauthLoginNotesVisible(view));

  view = applySignInFrame(view, { type: "cancelled" });
  assert.deepEqual(view, IDLE_OAUTH_LOGIN);
});

test("a device code sign-in shows the code and the page it belongs to", () => {
  const view = applySignInFrame(connectingOAuthLogin(), {
    type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.test/activate",
    intervalSeconds: 5, expiresInSeconds: 900,
  });
  assert.deepEqual(view.state, {
    phase: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.test/activate",
    intervalSeconds: 5, expiresInSeconds: 900,
  });
  assert.ok(oauthLoginWorking(view.state));
  assert.equal(oauthLoginPasting(view.state), false);
});

test("a select request carries the provider's own options", () => {
  const view = applySignInFrame(connectingOAuthLogin(), {
    type: "select_request", message: "Which workspace?", options: [{ id: "a", label: "Personal" }, { id: "b", label: "Work" }], token: "tok",
  });
  assert.equal(view.state.phase, "select");
  assert.deepEqual(view.state.options, [{ id: "a", label: "Personal" }, { id: "b", label: "Work" }]);
  assert.ok(oauthLoginWorking(view.state));
});

test("a frame the panel does not know leaves it where it was", () => {
  const before = applySignInFrame(connectingOAuthLogin(), GOOGLE_TERMS);
  for (const frame of [{ type: "the_next_pi_version" }, { type: "" }, {}]) {
    assert.deepEqual(applySignInFrame(before, /** @type {any} */ (frame)), before);
  }
});

test("an EventSource message becomes a frame, and a body that is not one is dropped", () => {
  assert.deepEqual(parseSignInFrame('{"type":"progress","message":"x"}'), { type: "progress", message: "x" });
  for (const body of ["", "not json", "null", "[]", '"text"', "{}", '{"type":42}', "true"]) {
    assert.equal(parseSignInFrame(body), null, body);
  }
});

test("pi's auth events become the frames, with the fields the panel reads", () => {
  let issued = 0;
  const token = () => `tok${++issued}`;
  assert.deepEqual(authEventFrame({ type: "auth_url", url: "https://example.test/a" }, token), {
    type: "auth", url: "https://example.test/a", instructions: null, token: "tok1",
  });
  // A browser sign-in that also takes a pasted redirect reuses the link's token.
  const link = authEventFrame({ type: "auth_url", url: "https://example.test/a", instructions: "Sign in" }, token);
  const paste = promptFrame({ type: "manual_code", message: "Paste the URL", placeholder: "http://..." }, link.token);
  assert.deepEqual(paste, { type: "prompt_request", message: "Paste the URL", placeholder: "http://...", token: "tok2" });
  assert.deepEqual(authEventFrame({ type: "device_code", userCode: "X", verificationUri: "https://example.test/d" }, token), {
    type: "device_code", userCode: "X", verificationUri: "https://example.test/d", intervalSeconds: null, expiresInSeconds: null,
  });
  assert.deepEqual(authEventFrame({ type: "info", message: "a note" }, token), { type: "info", message: "a note", links: [] });
  assert.deepEqual(authEventFrame({ type: "info", message: "a note", links: [{ url: "https://example.test/t" }] }, token), {
    type: "info", message: "a note", links: [{ url: "https://example.test/t", label: null }],
  });
  // Anything else is a line of progress: the panel shows one line, not a step.
  assert.deepEqual(authEventFrame({ type: "progress", message: "Waiting" }, token), { type: "progress", message: "Waiting" });
});

test("a prompt's frame answers the control it needs, and says whose token it takes", () => {
  assert.deepEqual(promptFrame({ type: "select", message: "Pick", options: [{ id: "a", label: "A" }] }, "tok"), {
    type: "select_request", message: "Pick", options: [{ id: "a", label: "A" }], token: "tok",
  });
  assert.deepEqual(promptFrame({ type: "prompt", message: "Type it", placeholder: null }, "tok"), {
    type: "prompt_request", message: "Type it", placeholder: null, token: "tok",
  });
  assert.equal(promptReusesSignInToken({ type: "manual_code", message: "Paste" }), true);
  assert.equal(promptReusesSignInToken({ type: "prompt", message: "Type" }), false);
  assert.equal(promptReusesSignInToken({ type: "select", message: "Pick", options: [] }), false);
});

test("the notes are shown for a sign-in on screen and hidden once it is over", () => {
  const withNote = applySignInFrame(connectingOAuthLogin(), GOOGLE_TERMS);
  for (const state of [{ phase: "idle" }, { phase: "success" }]) {
    assert.equal(oauthLoginNotesVisible({ state: /** @type {any} */ (state), notes: withNote.notes }), false, JSON.stringify(state));
  }
  for (const state of [{ phase: "connecting" }, { phase: "progress", message: "x" }, { phase: "error", message: "x" }, { phase: "auth", url: "u", instructions: null, token: "t", message: null, placeholder: null }]) {
    assert.equal(oauthLoginNotesVisible({ state: /** @type {any} */ (state), notes: withNote.notes }), true, JSON.stringify(state));
  }
});
