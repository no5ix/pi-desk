// Portals come from `react-dom`, never from `react`.
//
// In this app `react` resolves to `next/dist/compiled/react` — the React Server
// Components build, which does not export `createPortal`. Turbopack keeps the
// import, the value is `undefined` at runtime, and the component throws the
// moment it renders:
//
//   TypeError: (... compiled/react/index.js["createPortal"]) is not a function
//
// It is a render-time crash with a build-time-clean tree, so `tsc` (the React
// types do export `createPortal`) and eslint both stay silent, and the page only
// dies when the portalled surface opens. That is how the commit row's ref tip
// (`components/git/log/RefChips.tsx`) reached Safari: the tip is portalled to
// `document.body` so a row's `transform` cannot capture the fixed box, and the
// import named the wrong module. Every other portal in the repo — `AppPopoverMenu`,
// `DomContextMenuHost`, `ProjectContextMenu`, `ChatWindow`, `AppShell` — says
// `react-dom`. This test keeps the new files saying the same.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCAN_DIRS = ["app", "components", "hooks", "lib"];

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    out.push(full);
  }
  return out;
}

/** `import { a, createPortal as p } from "<source>"` — the specifiers and the module. */
function namedImports(text) {
  const imports = [];
  const re = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(re)) {
    const names = match[1]
      .split(",")
      .map((part) => part.trim().split(/\s+as\s+/)[0]?.trim())
      .filter(Boolean);
    imports.push({ module: match[2], names });
  }
  return imports;
}

test("createPortal is imported from react-dom, never from react", () => {
  const offenders = [];
  for (const dir of SCAN_DIRS) {
    const base = path.join(ROOT, dir);
    if (!fs.existsSync(base)) continue;
    for (const file of sourceFiles(base)) {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("createPortal")) continue;
      for (const { module: module_, names } of namedImports(text)) {
        if (module_ === "react" && names.includes("createPortal")) {
          const line = text.split("\n").findIndex((l) => /import[^;]*\bcreatePortal\b[^;]*from\s*["']react["']/.test(l)) + 1;
          offenders.push(`${path.relative(ROOT, file)}${line ? `:${line}` : ""}`);
        }
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `createPortal is not exported by the React Server Components build that \`react\` resolves to in this app; ` +
      `import it from "react-dom". Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("the ref tip portals through react-dom", () => {
  // The one file that shipped the bug: pinned by name so the fix stays.
  const text = fs.readFileSync(path.join(ROOT, "components/git/log/RefChips.tsx"), "utf8");
  assert.match(text, /import\s*\{\s*createPortal\s*\}\s*from\s*["']react-dom["']/);
  assert.ok(!/from\s*["']react["']/.test(text.split("\n").find((l) => l.includes("createPortal")) ?? ""));
});
