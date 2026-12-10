import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Monaco 0.52.2 installs a Safari clipboard workaround on every click/keydown.
// On an insecure origin Safari omits navigator.clipboard; the unguarded access
// throws before Monaco can fall back to its document.execCommand copy path.
const file = fileURLToPath(new URL(
  "../node_modules/monaco-editor/esm/vs/platform/clipboard/browser/clipboardService.js",
  import.meta.url,
));
let source = readFileSync(file, "utf8");

const guard = "const clipboard = getActiveWindow()?.navigator?.clipboard;";
if (source.includes(guard)) {
  process.exit(0);
}

const handlerStart = /(const handler = \(\) => \{\s*)(const currentWritePromise = new DeferredPromise\(\);)/;
if (!handlerStart.test(source)) {
  throw new Error("Could not find Monaco's WebKit clipboard handler; the installed Monaco source may have changed.");
}

source = source.replace(
  handlerStart,
  `$1${guard}
            if (typeof clipboard?.write !== "function") {
              return;
            }
            $2`,
);

const unguardedWrite = "getActiveWindow().navigator.clipboard.write(";
if (!source.includes(unguardedWrite)) {
  throw new Error("Could not find Monaco's WebKit clipboard write call.");
}
source = source.replace(unguardedWrite, "clipboard.write(");
writeFileSync(file, source);
