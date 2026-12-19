// Builds the fixed tool-implementation bundle the per-session sandbox executor runs.
//
// Why a bundle: the session executor must stay lightweight (no AgentSession, no
// model/provider clients, no extensions, no conversation state) while preserving the
// exact semantics of pi's built-in read/write/edit/grep/find/ls/bash tools. This
// script bundles the *installed* pi SDK's tool implementation modules (and only
// their transitive runtime graph) into one vendored ESM file the executor imports.
// It is a build-time dependency; the executor never resolves the pi SDK itself.
//
// Regenerate after any pi SDK bump:  npm run session-tools
import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The exports map hides the package internals, so resolve the root from the public
// entry's own URL: dist/index.js lives one level below the package root.
const entryUrl = import.meta.resolve('@earendil-works/pi-coding-agent', path.join(repoRoot, 'package.json'));
const sdkRoot = path.resolve(fileURLToPath(entryUrl), '..', '..');
const toolsEntry = path.join(sdkRoot, 'dist', 'core', 'tools', 'index.js');
const bashOps = path.join(sdkRoot, 'dist', 'core', 'tools', 'bash.js');

const shim = [
  'export {',
  '  createTool,',
  '  createReadTool,',
  '  createWriteTool,',
  '  createEditTool,',
  '  createGrepTool,',
  '  createFindTool,',
  '  createLsTool,',
  '} from ' + JSON.stringify(toolsEntry) + ';',
  'export { createLocalBashOperations } from ' + JSON.stringify(bashOps) + ';',
].join(String.fromCharCode(10));

const outfile = path.join(repoRoot, 'lib', 'sandbox', 'vendor', 'session-tools.bundle.mjs');
const result = await build({
  stdin: {
    contents: shim,
    resolveDir: repoRoot,
    sourcefile: 'session-tools-shim.mjs',
    loader: 'js',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  banner: {
    // The tool graph reaches CJS packages (cross-spawn and friends); give the ESM
    // output a real require so bundled CJS interop works.
    js: "import { createRequire as __piDeskCreateRequire } from 'node:module'; const require = __piDeskCreateRequire(import.meta.url);",
  },
  target: 'node22',
  legalComments: 'none',
  write: false,
  metafile: true,
});
const banner = [
  '// GENERATED FILE - do not edit. Source: the installed @earendil-works/pi-coding-agent',
  '// tool implementations (read/write/edit/grep/find/ls + local bash operations).',
  '// Regenerate with:  npm run session-tools   (run it after every pi SDK bump).',
  '// The per-session sandbox executor (bin/session-executor.mjs) imports ONLY this file:',
  '// no session, model, provider, auth, extension, or MCP code is bundled, so the',
  '// executor process stays small and carries no credentials by construction.',
].join(String.fromCharCode(10));
mkdirSync(path.dirname(outfile), { recursive: true });
writeFileSync(outfile, banner + String.fromCharCode(10) + result.outputFiles[0].text, 'utf8');
const inputCount = Object.keys(result.metafile.inputs).length;
process.stdout.write('session-tools bundle written: ' + path.relative(repoRoot, outfile)
  + ' (' + Math.round(Buffer.byteLength(result.outputFiles[0].text) / 1024) + ' KiB, ' + inputCount + ' modules)\n');
