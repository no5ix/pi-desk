import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { CodeBlock } from "../components/MermaidBlock";

/**
 * The chat's fenced block, mounted alone: the header's language label and the two
 * controls the reader asked to be glyphs (2026-12). Plain `text` on purpose — the
 * screenshot that opened this was a ```text fence, and a plain fence is the one that
 * carries no preview toggle beside the two buttons.
 */
const CODE = [
  "Pi SDK runtime: stopped (its sessions are journalled; the runtime starts again with the server).",
  "stopped the dev server pid 47112 (SIGTERM; its run record, if any, is its own to clean).",
  "the header's two controls are glyphs now, and the copy answers with a check for a second",
  "line five",
  "line six",
  "line seven",
].join("\n");

const theme = "dark";
try { localStorage.setItem("pi-theme", theme); } catch { /* private mode */ }
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", true);

const root = document.getElementById("root");
root.style.width = "620px";
root.style.padding = "18px";

createRoot(root).render(
  <I18nProvider>
    <CodeBlock code={CODE} lang="text" />
  </I18nProvider>,
);
