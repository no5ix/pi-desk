import assert from "node:assert/strict";
import test from "node:test";
import { classifyBashCommand, parseShellCommand } from "./sentinel-classifier.mjs";
const cwd = "/Users/u/proj";
const route = (c) => classifyBashCommand(c, { cwd }).route;
test("simple workspace commands stay sandboxed", () => {
  for (const c of ["ls -la", "npm test", "grep -r x . | head", "cat foo.txt > out.txt", "git status", "FOO=bar ls"]) assert.equal(route(c), "sandbox", c);
});
test("outside access routes to Sentinel", () => {
  for (const c of ["curl https://example.com", "sudo ls", "echo hi > /etc/passwd", "cat ~/secret", "git push origin main", "bash run.sh", "node -e 'console.log(1)'", "npm install lodash", "ls; rm -rf /tmp/x", "ssh host ls"]) assert.equal(route(c), "sentinel", c);
});
test("dynamic and unsupported syntax is not silently safe", () => {
  for (const c of ["echo $(whoami)", "(ls)", "if true; then ls; fi", "cat <<EOF", "ls >", "echo `whoami`"]) {
    const r = classifyBashCommand(c, { cwd });
    assert.equal(r.route, "sentinel", c); assert.equal(r.analysisComplete, false, c);
  }
});
test("parser handles pipelines, chaining, redirects, env assignments", () => {
  const p = parseShellCommand("A=1 grep -r x . | head -5 && cat f > out.txt");
  assert.equal(p.ok, true); assert.equal(p.commands.length, 3);
  assert.deepEqual(p.commands[0].envAssignments, ["A=1"]);
  assert.equal(p.commands[2].redirects[0].target, "out.txt");
});
