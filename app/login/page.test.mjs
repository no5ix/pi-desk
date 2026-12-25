import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The sign-in page is server-rendered, and a translation tool or a heading-anchor extension
// that ignores the page's `translate="no"` / `notranslate` / `<meta name="google"
// content="notranslate">` rewrites the brand heading before React hydrates — measured as
// `id="Pi-Desk"`, the tool's own slug of the text it found. React then reports an attribute the
// app never wrote as a hydration mismatch it will not patch. The heading carries no id, aria
// target, or scroll anchor in this app, so the element opts out of the attribute comparison and
// the mismatch stops hiding the mismatches that would matter.

const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the brand heading opts out of the hydration attribute comparison", () => {
  assert.match(source, /<h1 suppressHydrationWarning>Pi Desk<\/h1>/,
    "the untranslated brand is the element an extension rewrites");
  assert.match(source, /<header className="web-login-brand">[\s\S]*?<h1 suppressHydrationWarning>Pi Desk<\/h1>/,
    "the opt-out is on the brand heading, not on the form's fields");
});

test("the sign-in form keeps its single password field and submit button", () => {
  assert.match(source, /className="web-login-brand"[\s\S]*?<h1 suppressHydrationWarning>Pi Desk<\/h1>[\s\S]*?<p>\{t\("auth\.prompt"\)\}<\/p>/,
    "the strings that are translated stay under the comparison");
  assert.match(source, /<label className="web-login-label" htmlFor="web-login-password">\{t\("auth\.password"\)\}<\/label>/);
  assert.match(source, /id="web-login-password"\n\s*type="password"/);
  assert.match(source, /<button\n\s*type="submit"\n\s*disabled=\{busy \|\| !password\}\n\s*aria-label=\{busy \? t\("auth\.loggingIn"\) : t\("auth\.logIn"\)\}/,
    "the submit is icon-only inside the field, with its name kept for assistive tech");
  assert.doesNotMatch(source, /<button[\s\S]*?\{busy \? t\("auth\.loggingIn"\) : t\("auth\.logIn"\)\}\s*<\/button>/,
    "no Log in / Logging in text is rendered inside the password field");
});

test("the password field is a borderless plate with no focus highlight", () => {
  const css = readFileSync(new URL("../../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(css, /\.web-login-composer \{\n\s*border: none;\n\s*background: var\(--composer-bg\);\n\s*box-shadow: none;\n\}/,
    "no border at rest, and a proper background colour instead");
  assert.match(css, /\.web-login-composer:focus-within \{\n\s*border: none;\n\s*background: var\(--composer-bg\);\n\s*box-shadow: none;\n\}/,
    "clicking the field shows no accent border or ring");
  assert.match(css, /\.web-login-form input:focus \{\n\s*outline: none;\n\s*box-shadow: none;\n\}/);
});

test("the first render is the server's locale, so translated rows cannot mismatch", () => {
  const i18n = readFileSync(new URL("../../hooks/useI18n.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(i18n, /const value = useMemo\(\(\) => \(\{ locale: hydrated \? locale : defaultLocale/,
    "the provider paints English until hydration, exactly as the server did");
});
