import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The committed table is what the installed Monaco says, byte for byte.
 *
 * This is the seam that keeps the whole feature honest: the option ids, the key
 * codes, the command labels and the default chords are not a list someone wrote,
 * so a Monaco upgrade has exactly one outcome — regenerate, and the pages follow.
 * A drift failure here is not a broken test to relax; it means the checked-in
 * table and the shipped editor have started to disagree, and the Settings page is
 * describing an editor that is not installed.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const committed = path.join(repoRoot, "lib/editor/settings/monaco-generated.ts");

test("regenerating from the installed Monaco reproduces the committed table", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "monaco-gen-"));
  const scratch = path.join(dir, "monaco-generated.ts");
  try {
    execFileSync(process.execPath, [path.join(repoRoot, "scripts/generate-monaco-keys.mjs"), repoRoot, scratch], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const generated = readFileSync(scratch, "utf8");
    const checkedIn = readFileSync(committed, "utf8");
    if (generated !== checkedIn) {
      const generatedLines = generated.split("\n");
      const checkedLines = checkedIn.split("\n");
      const first = generatedLines.findIndex((line, index) => checkedLines[index] !== line);
      assert.fail(
        `the committed table is not what the installed Monaco produces. `
        + `First difference at line ${first + 1}: generated ${JSON.stringify(generatedLines[first])}, `
        + `committed ${JSON.stringify(checkedLines[first])}. Run \`node scripts/generate-monaco-keys.mjs\` and commit the result.`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the generator refuses an uninstalled Monaco rather than emitting an empty table", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "monaco-gen-missing-"));
  try {
    assert.throws(
      () => execFileSync(process.execPath, [path.join(repoRoot, "scripts/generate-monaco-keys.mjs"), dir, path.join(dir, "out.ts")], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
      (error) => /monaco-editor is not installed/.test(`${error.stderr ?? ""}${error.stdout ?? ""}`),
      "an empty table must not be written when the package is missing",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
