// The runtime and gateway processes load the app's own TypeScript through Node's built-in type
// stripping - stable and warning-free on the engines floor (Node >= 22.19), with no flags.
//
// Type stripping *refuses* (does not transform) a handful of TypeScript constructs: constructor
// parameter properties, enums, namespaces, and decorators. Those are exactly what the long-dead
// `--experimental-transform-types` flag existed for, and that flag printed
// `ExperimentalWarning: Transform Types is an experimental feature ...` on **every** runtime and
// gateway boot - the single source of that warning in this app.
//
// So the flag is gone, and this test is what keeps it gone: the moment any first-party TypeScript
// reintroduces transform-only syntax, plain stripping fails at boot and this test names the file
// first. Fix the syntax (declare the field, assign in the constructor; a const object for an enum;
// a plain module for a namespace), never re-add the flag.
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { RUNTIME_START_ARGS } from "../bin/runtime.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The trees the plain-Node processes can reach: the runtime closure, the web tree (routes share
 *  modules with the runtime), and the client tree (shares `lib/` modules with both). */
const ROOTS = ["app", "components", "hooks", "lib", "runtime", "relay", "relay-shell", "bin", "scripts"];

function tsFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(entry)) out.push(p);
    }
  };
  for (const root of ROOTS) {
    try {
      walk(join(repoRoot, root));
    } catch {
      // A tree absent from this checkout is nothing to scan.
    }
  }
  return out;
}

/** Transform-only constructs Node's strip-only mode refuses. */
function transformOnlySyntax(file) {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const has = (node, kind) => (node.modifiers ?? []).some((m) => m.kind === kind);
  const visit = (node) => {
    // A parameter property: `constructor(private readonly x: T)`.
    if (ts.isParameter(node) && [
      ts.SyntaxKind.PublicKeyword,
      ts.SyntaxKind.PrivateKeyword,
      ts.SyntaxKind.ProtectedKeyword,
      ts.SyntaxKind.ReadonlyKeyword,
    ].some((kind) => has(node, kind))) {
      found.push(`line ${line(node.getStart(source))}: constructor parameter property`);
    }
    if (ts.isEnumDeclaration(node)) found.push(`line ${line(node.getStart(source))}: enum`);
    if (ts.isModuleDeclaration(node) && has(node, ts.SyntaxKind.NamespaceKeyword)) {
      found.push(`line ${line(node.getStart(source))}: namespace`);
    }
    if (
      (ts.isClassDeclaration(node) || ts.isMethodDeclaration(node)
        || ts.isPropertyDeclaration(node) || ts.isGetAccessorDeclaration(node)
        || ts.isSetAccessorDeclaration(node) || ts.isParameter(node))
      && (node.modifiers ?? []).some((m) => ts.isDecorator(m))
    ) {
      found.push(`line ${line(node.getStart(source))}: decorator`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("first-party TypeScript is strip-only compatible (no transform types needed)", () => {
  const offenders = [];
  for (const file of tsFiles()) {
    const hits = transformOnlySyntax(file);
    if (hits.length) offenders.push(`${relative(repoRoot, file)}: ${hits.join("; ")}`);
  }
  assert.deepEqual(offenders, [], [
    "Node's stable type stripping (no --experimental-transform-types) refuses these constructs;",
    "declare fields and assign in the constructor / use const objects / plain modules instead.",
    "",
    ...offenders,
  ].join("\n"));
});

test("the runtime launch argv carries no transform-types flag (no ExperimentalWarning at boot)", () => {
  // The gateway spawn in bin/runtime.mjs is the sibling of this argv: same rule, no transform flag.
  assert.equal(
    RUNTIME_START_ARGS.some((arg) => String(arg).includes("transform-types")),
    false,
    "--experimental-transform-types prints its ExperimentalWarning on every boot; the tree is strip-only compatible, the flag is dead weight",
  );
});

test("the gateway spawn argv carries no transform-types flag", () => {
  const source = readFileSync(join(repoRoot, "bin", "runtime.mjs"), "utf8");
  const gatewaySpawn = source.match(/child = spawn\(process\.execPath, \[([\s\S]*?)\], \{\s*\n\s*cwd,\s*\n\s*env: \{\s*\n\s*\.\.\.env,\s*\n\s*PI_RUNTIME_CWD/);
  assert.ok(gatewaySpawn, "the gateway spawn in bin/runtime.mjs was not found - re-locate it, do not drop this guard");
  assert.equal(gatewaySpawn[1].includes("transform-types"), false, "the gateway boots with the Transform Types ExperimentalWarning again");
});
