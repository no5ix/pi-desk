import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { CodemodeCallList, codemodeCallKey } = await jiti.import("./CodemodeToolView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

test("codemodeCallKey keeps concurrent calls with the SDK placeholder id distinct", () => {
  // While a nested call runs, the SDK records it under
  // `<codemode call id>/?` and only swaps in the real id when it finishes,
  // so a Promise.allSettled script publishes several rows with one id.
  const placeholder = "call_ad62ef11d6c7334481a1338099f0103e_0/?";
  const keys = [0, 1, 2].map((index) => codemodeCallKey({ id: placeholder }, index));
  assert.equal(new Set(keys).size, 3);
  // A row's key changes when its id resolves from the placeholder to the
  // real one (the row is stateless, so the remount is harmless); the
  // position keeps that change from colliding with another row's key.
  assert.notEqual(
    codemodeCallKey({ id: placeholder }, 1),
    codemodeCallKey({ id: "call_ad62ef11d6c7334481a1338099f0103e_0/2" }, 1),
  );
  assert.equal(
    codemodeCallKey({ id: "call_ad62ef11d6c7334481a1338099f0103e_0/2" }, 1),
    codemodeCallKey({ id: "call_ad62ef11d6c7334481a1338099f0103e_0/2" }, 1),
  );
});

test("codemodeCallKey distinguishes calls without an id", () => {
  assert.notEqual(codemodeCallKey({ id: "" }, 0), codemodeCallKey({ id: "" }, 1));
});

test("concurrent running calls sharing the placeholder id render as separate rows", () => {
  const placeholder = "call_ad62ef11d6c7334481a1338099f0103e_0/?";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(CodemodeCallList, {
        calls: [
          { id: placeholder, name: "read", args: "{\"path\":\"a\"}", status: "running" },
          { id: placeholder, name: "bash", args: "{\"command\":\"ls\"}", status: "running" },
          { id: "call_ad62ef11d6c7334481a1338099f0103e_0/1", name: "grep", args: "{}", status: "ok", durationMs: 12 },
        ],
        omitted: 0,
        divider: "1px solid var(--border)",
      }),
    ),
  );
  assert.match(html, />read</);
  assert.match(html, />bash</);
  assert.match(html, />grep</);
});
