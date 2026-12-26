import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBashCommand } from "./sentinel-command-analysis.mjs";

const cwd = "/tmp/pi-workspace";

test("ordinary workspace commands remain sandboxed", () => {
  const result = analyzeBashCommand({ command: "npm run build", cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("the short sleep-and-tail diagnostic command stays on the sandboxed path", () => {
  const result = analyzeBashCommand({
    command: 'sleep 9; tail -1 /tmp/splash-release.log',
    cwd,
  });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("absolute executable paths are not mistaken for write destinations", () => {
  const insideResult = analyzeBashCommand({ command: "/usr/bin/touch ./inside.txt", cwd });
  assert.equal(insideResult.requiresSentinel, false);
  assert.ok(!insideResult.paths.includes("/usr/bin/touch"));

  const outsideResult = analyzeBashCommand({ command: "/usr/bin/touch /tmp/outside.txt", cwd });
  assert.equal(outsideResult.requiresSentinel, true);
  assert.ok(outsideResult.paths.includes("/tmp/outside.txt"));
});



test("explicit session writable roots do not trigger Sentinel", () => {
  const result = analyzeBashCommand({
    command: "touch /tmp/allowed/output.txt",
    cwd,
    workspaceRoots: [cwd, "/tmp/allowed"],
  });
  assert.equal(result.requiresSentinel, false);
});

test("outside reads remain on the sandboxed path", () => {
  const result = analyzeBashCommand({ command: "cat /etc/hosts", cwd });
  assert.equal(result.requiresSentinel, false);
});

test("outside writes require Sentinel", () => {
  const result = analyzeBashCommand({ command: "touch /etc/hosts", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.reasons.some((reason) => reason.includes("/etc/hosts")));
});

test("relative write traversal outside the workspace requires Sentinel", () => {
  const result = analyzeBashCommand({ command: "touch ../../secrets.txt", cwd });
  assert.equal(result.requiresSentinel, true);
});

test("dynamic shell syntax is never silently classified as safe", () => {
  for (const command of ["cat $CONFIG", "echo $(pwd)", "cat `printf /etc/passwd`"]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
    assert.equal(result.complete, false, command);
  }
});

test("read-only compound command lists are analyzed without blanket escalation", () => {
  const command = "sleep 240; tail -5 /tmp/splash-notch-suite.log; echo ====; grep -c 'error:' /tmp/splash-notch-suite.log";
  const result = analyzeBashCommand({ command, cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("writes inside compound command lists and control flow still require Sentinel", () => {
  for (const command of [
    "printf x; touch /tmp/out",
    "if true; then touch /tmp/out; fi",
    'echo "$(touch /tmp/out)"',
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
    assert.ok(result.reasons.some((reason) => reason.includes("/tmp/out")), command);
  }
});

test("relative writes after shell working-directory changes require Sentinel", () => {
  for (const command of [
    "cd /tmp && touch relative-output.txt",
    "pushd /tmp; touch relative-output.txt",
    "cd /tmp && python -c \"open('relative-output.txt', 'w').write('x')\"",
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
    assert.equal(result.complete, false, command);
    assert.ok(result.reasons.some((reason) => reason.includes("working-directory change")), command);
    assert.deepEqual(result.paths, [], command);
  }

  assert.equal(analyzeBashCommand({ command: "cd /tmp && pwd", cwd }).requiresSentinel, false);
});

test("redirects attached to compound commands are analyzed", () => {
  const result = analyzeBashCommand({ command: "{ echo hello; } > /tmp/compound-output.txt", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.paths.includes("/tmp/compound-output.txt"));
});

test("incomplete Bash syntax fails closed with an incomplete analysis", () => {
  const result = analyzeBashCommand({ command: "echo 'unfinished", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.equal(result.complete, false);
});

test("here-document data expansions are not mistaken for filesystem path expansions", () => {
  const result = analyzeBashCommand({ command: "cat <<EOF\n$HOME\nEOF", cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("shell interpreters executing script files or redirected stdin require Sentinel", () => {
  for (const command of ["bash ./script.sh", "sh < ./script.sh", "bash -s", "bash -lc 'touch /tmp/out'"]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
});
test("shell interpreters executing here-document scripts require Sentinel", () => {
  const result = analyzeBashCommand({ command: "bash <<EOF\ntouch /tmp/out\nEOF", cwd });
  assert.equal(result.requiresSentinel, true);
});

test("command substitutions inside here-documents are traversed", () => {
  const result = analyzeBashCommand({ command: "cat <<EOF\n$(touch /tmp/out)\nEOF", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.reasons.some((reason) => reason.includes("/tmp/out")));
});
test("global install and system-level commands require Sentinel", () => {
  for (const command of ["npm install -g typescript", "brew install jq", "sudo touch /tmp/privileged"]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
});

test("outside redirection targets require Sentinel", () => {
  const result = analyzeBashCommand({ command: "printf data > /tmp/result.txt", cwd });
  assert.equal(result.requiresSentinel, true);
});

test("paths embedded in quoted interpreter source require Sentinel", () => {
  const result = analyzeBashCommand({ command: "python -c \"open('/etc/passwd', 'w').write('x')\"", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.paths.includes("/etc/passwd"));
});

test("URLs do not become local absolute-path requests", () => {
  const result = analyzeBashCommand({ command: "curl https://example.com/path", cwd });
  assert.equal(result.requiresSentinel, false);
});


test("package prefix and target flags are checked against the session roots", () => {
  assert.equal(analyzeBashCommand({ command: "npm --prefix ./vendor install demo", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "npm --prefix /tmp/vendor install demo", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "pip install --target ./vendor demo", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "pip install --target /tmp/vendor demo", cwd }).requiresSentinel, true);
});

test("sed and Perl in-place commands inspect edited files, not script expressions", () => {
  assert.equal(analyzeBashCommand({ command: "sed -i '' 's/foo/bar/' ./file.txt", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "sed -i '' 's/foo/bar/' /tmp/file.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "perl -pi -e 's/foo/bar/' ./file.txt", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "perl -pi -e 's/foo/bar/' /tmp/file.txt", cwd }).requiresSentinel, true);
});

test("copy commands check destinations rather than read-only sources", () => {
  assert.equal(analyzeBashCommand({ command: "cp /etc/hosts ./hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cp /etc/hosts ./hosts > /tmp/copy.log", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cp /etc/hosts ./hosts > ./copy.log", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cat < /etc/hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cat < /etc/hosts > ./copy.txt", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cat /etc/hosts > ./copy.txt", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cat /etc/hosts > /tmp/copy.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cat < /etc/hosts > /tmp/copy.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cp ./hosts /tmp/hosts", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "install /etc/hosts ./hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "dd if=/etc/hosts of=./hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "dd if=./input of=/tmp/output", cwd }).requiresSentinel, true);
});

test("Git clone source paths are not mistaken for destination writes", () => {
  assert.equal(analyzeBashCommand({ command: "git clone /tmp/source", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git clone --depth 1 /tmp/source", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git clone https://example.com/repo.git", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git clone https://example.com/repo.git /tmp/destination", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git clone /tmp/source /tmp/destination", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git clone --separate-git-dir=/tmp/gitdir /tmp/source", cwd }).requiresSentinel, true);
});

test("compact redirection targets require Sentinel", () => {
  const result = analyzeBashCommand({ command: "printf data>/tmp/output.txt", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.paths.includes("/tmp/output.txt"));
});

test("relative traversal inside quoted interpreter source requires Sentinel", () => {
  const result = analyzeBashCommand({ command: "python -c \"open('../secret.txt', 'w').write('x')\"", cwd });
  assert.equal(result.requiresSentinel, true);
  assert.ok(result.paths.includes("/secret.txt") || result.paths.includes("/tmp/secret.txt"));
});

test("env-prefixed writes require Sentinel review", () => {
  const result = analyzeBashCommand({ command: "env FOO=bar touch /tmp/outside.txt", cwd });
  assert.equal(result.requiresSentinel, true);
});

test("simple command prefixes are unwrapped without escalating read-only lookups", () => {
  assert.equal(analyzeBashCommand({ command: "command ls /etc", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "command -v git", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "command -p touch /tmp/outside.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "builtin printf hello", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "builtin eval 'touch /tmp/outside.txt'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "env FOO=bar command touch /tmp/outside.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "command env FOO=bar touch /tmp/outside.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "env FOO=bar command ls /etc", cwd }).requiresSentinel, false);
});

test("simple env prefixes are unwrapped, but env-only redirections remain writes", () => {
  assert.equal(analyzeBashCommand({ command: "env FOO=bar cat /etc/hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "env -i FOO=bar cat /etc/hosts", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "env FOO=bar > /tmp/environment.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "env -S 'touch /tmp/outside.txt'", cwd }).requiresSentinel, true);
});

test("writes into executable directories are not exempt", () => {
  const result = analyzeBashCommand({ command: "touch /usr/bin/owned", cwd });
  assert.equal(result.requiresSentinel, true);
});


test("shell operators inside quoted arguments are not treated as compound syntax", () => {
  const result = analyzeBashCommand({ command: "printf 'a;b|c'", cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("shell comments do not trigger expansion or compound-command review", () => {
  for (const command of ["echo hello # $HOME *", "echo hello # comment; touch /tmp/outside.txt", "echo hello;# $HOME *"]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, false, command);
    assert.equal(result.complete, true, command);
  }
});

test("quoted shell metacharacters stay literal while real expansions are escalated", () => {
  for (const command of ["printf '*'", "printf '$HOME'", 'printf "\\$HOME"', "grep '[a-z]*' file.txt", "ls *.txt"]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, false, command);
    assert.equal(result.complete, true, command);
  }
  for (const command of ["echo $HOME", "echo ~/file.txt", "echo ~otheruser/file.txt", "echo \"$HOME\""]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
});


test("mktemp explicit destinations are checked against the session roots", () => {
  assert.equal(analyzeBashCommand({ command: "mktemp", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "mktemp ./temporary.XXXXXX", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "mktemp /tmp/temporary.XXXXXX", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "mktemp -p /tmp temporary.XXXXXX", cwd }).requiresSentinel, true);
});

test("bare dot and parent-directory destinations are resolved correctly", () => {
  assert.equal(analyzeBashCommand({ command: "touch .", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cp /etc/hosts .", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cp file.txt ..", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cp file.txt ../", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "python -c \"open('..', 'w')\"", cwd }).requiresSentinel, true);
});

test("quoted interpreter paths with internal traversal are resolved relative to cwd", () => {
  assert.equal(analyzeBashCommand({ command: "python -c \"open('foo/../inside.txt', 'w')\"", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "python -c \"open('foo/../../outside.txt', 'w')\"", cwd }).requiresSentinel, true);
});

test("interpreter file writes recognize keyword modes and Node write APIs", () => {
  assert.equal(analyzeBashCommand({ command: "python -c \"open('/tmp/outside.txt', mode='w').write('x')\"", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "node -e \"require('fs').openSync('/tmp/outside.txt', 'w')\"", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "python -c \"open('/tmp/outside.txt', 'r+').write('x')\"", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "python -c \"open('/tmp/outside.txt', 'rb+').write(b'x')\"", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "node -e \"require('fs').openSync('/tmp/outside.txt', 'r+')\"", cwd }).requiresSentinel, true);
});

test("external interpreter script files require Sentinel review", () => {
  for (const command of ["python ./script.py", "node ./script.js", "ruby ./script.rb", "php ./script.php"]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
});
test("read-only inline interpreter snippets stay sandboxed", () => {
  assert.equal(analyzeBashCommand({ command: "python -c \"print('hello')\"", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "node -e \"console.log('hello')\"", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "python -c \"import os; os.system('touch /tmp/outside.txt')\"", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "node -e \"require('fs').writeFileSync('/tmp/outside.txt', 'x')\"", cwd }).requiresSentinel, true);
});

test("Perl open and sysopen write modes require Sentinel review", () => {
  assert.equal(analyzeBashCommand({ command: "perl -e 'open(FH, \">\", \"/tmp/outside.txt\")'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "perl -e 'open my $fh, \">>\", \"/tmp/outside.txt\";'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "perl -e 'sysopen(FH, \"/tmp/outside.txt\", O_WRONLY|O_CREAT)'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "perl -e 'open(FH, \"<\", \"/tmp/input.txt\")'", cwd }).requiresSentinel, false);
});

test("PHP fopen modes distinguish writes from read-only opens", () => {
  assert.equal(analyzeBashCommand({ command: "php -r 'fopen(\"/tmp/outside.txt\", \"w\");'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "php -r 'fopen(\"/tmp/outside.txt\", \"a+\");'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "php -r 'fopen(\"/tmp/input.txt\", \"r\");'", cwd }).requiresSentinel, false);
});

test("Perl pipe opens and PHP process APIs require Sentinel review", () => {
  assert.equal(analyzeBashCommand({ command: "perl -e 'open(FH, \"|-\", \"touch /tmp/outside.txt\")'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "php -r 'shell_exec(\"touch /tmp/outside.txt\");'", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "php -r 'proc_open(\"touch /tmp/outside.txt\", [], $pipes);'", cwd }).requiresSentinel, true);
});

test("command wrappers and inline interpreters require Sentinel review", () => {
  const commands = [
    "command touch /tmp/outside.txt",
    "doas touch /tmp/outside.txt",
    "su -c 'touch /tmp/outside.txt'",
    "pkexec touch /tmp/outside.txt",
    "eval 'touch /tmp/outside.txt'",
    "source ./write-outside.sh",
    "xcrun swift -e 'try! \"x\".write(toFile: \"/tmp/outside.txt\", atomically: true, encoding: .utf8)'",
    "sh -c 'touch /tmp/outside.txt'",
    "python -c \"import os; os.system('touch /tmp/outside.txt')\"",
    "find . -exec touch /tmp/outside.txt \\;",
    "awk '{system(\\\"touch /tmp/outside.txt\\\")}' input.txt",
    "rsync source.txt /tmp/outside.txt",
    "scp source.txt /tmp/outside.txt",
    "tar xf archive.tar -C /tmp",
  ];
  for (const command of commands) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
  }
});

test("quoted strings that resemble output flags are not treated as output options", () => {
  assert.equal(
    analyzeBashCommand({ command: "clang -DNAME='-o /tmp/not-an-output' main.c", cwd }).requiresSentinel,
    false,
  );
});

test("output flags are interpreted by the executable, not by spelling alone", () => {
  assert.equal(analyzeBashCommand({ command: "grep -o pattern file.txt", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "curl -o /tmp/download.bin https://example.com/file", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "wget -o /tmp/wget.log https://example.com/file", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "pip install --target /tmp/packages demo", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "clang -o /tmp/program main.c", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "go build -o /tmp/program .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "go build -o/tmp/program .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "curl -o/tmp/download.bin https://example.com/file", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "sort -o /tmp/sorted input.txt", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "javac -d /tmp/classes Main.java", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cmake -B /tmp/build .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cargo build --target-dir /tmp/build", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cargo install ripgrep", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "cargo install --root ./vendor ripgrep", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "cargo install --root /tmp/vendor ripgrep", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "swift build --build-path /tmp/build", cwd }).requiresSentinel, true);
});

test("file descriptor duplication is not mistaken for a filesystem write", () => {
  const result = analyzeBashCommand({ command: "printf hello 2>&1", cwd });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("read-write and noclobber output redirections require Sentinel", () => {
  for (const command of [
    "printf x <> /tmp/read-write.txt",
    "printf x >| /tmp/noclobber.txt",
    "printf x &> /tmp/both-streams.txt",
    "printf x &>> /tmp/append-both.txt",
    "printf x >& /tmp/redirect-both.txt",
  ]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
});


test("file-descriptor and combined-stream redirections are parsed without false compound-command escalation", () => {
  assert.equal(analyzeBashCommand({ command: "printf hello 2>&1", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "printf hello 2>/tmp/stderr.log", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "printf hello &> ./combined.log", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "printf hello &> /tmp/combined.log", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "printf hello &>> /tmp/combined.log", cwd }).requiresSentinel, true);
});

test("Git config writes outside the session repository require Sentinel review", () => {
  assert.equal(analyzeBashCommand({ command: "git config --global user.name Agent", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git config --system --add safe.directory /tmp/repo", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git config --file /tmp/gitconfig user.name Agent", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git -C ./repo config --global user.name Agent", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git -c core.pager=cat config --system --add safe.directory /tmp/repo", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git config --global --get user.name", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git config --global user.name", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git config --global --show-origin user.name", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git config --global --show-origin user.name Agent", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git config --global --show-scope user.name Agent", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "git config --global --unset user.name", cwd }).requiresSentinel, true);
});

test("Git global path options cannot redirect writes outside session roots unnoticed", () => {
  for (const command of [
    "git --git-dir=/tmp/external/.git config user.name Agent",
    "git --git-dir /tmp/external/.git config --local user.name Agent",
    "git --git-dir=../external/.git add file.txt",
    "git --work-tree=/tmp/external checkout main",
  ]) {
    assert.equal(analyzeBashCommand({ command, cwd }).requiresSentinel, true, command);
  }
  assert.equal(analyzeBashCommand({ command: "git --git-dir=/tmp/external/.git status", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "git --git-dir=./.git config user.name Agent", cwd }).requiresSentinel, false);
});

test("tar archive creation outside the session roots requires Sentinel", () => {
  assert.equal(analyzeBashCommand({ command: "tar -czf ./out.tgz .", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "tar -czf /tmp/out.tgz .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "tar cf /tmp/out.tar .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "tar cf ./out.tar .", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "tar --file=/tmp/out.tar -c .", cwd }).requiresSentinel, true);
  assert.equal(analyzeBashCommand({ command: "tar -c --file out.tar ./dir", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "tar tf /tmp/list.tar", cwd }).requiresSentinel, false);
  assert.equal(analyzeBashCommand({ command: "tar -czf - ./dir", cwd }).requiresSentinel, false);
});

test("Git read commands do not become writes because an argument contains a write-like word", () => {
  const result = analyzeBashCommand({
    command: "git log --format=commit -- /tmp/outside/file.txt",
    cwd,
  });
  assert.equal(result.requiresSentinel, false);
  assert.equal(result.complete, true);
});

test("Git mutating subcommands are recognized after global options", () => {
  for (const command of [
    "git -C /tmp/outside fetch",
    "git --git-dir=/tmp/outside/.git pull",
    "git -c advice.detachedHead=false -C /tmp/outside switch main",
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
  }
});

test("Git read-only commands remain ordinary even with external repository paths", () => {
  for (const command of [
    "git -C /tmp/outside status",
    "git --git-dir=/tmp/outside/.git log -1",
    "git -c core.quotepath=false status",
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, false, command);
  }
});

test("Git inspection subcommands and listing modes are not classified as writes", () => {
  for (const command of [
    "git branch --show-current",
    "git branch --list feature",
    "git tag --list",
    "git worktree list",
    "git submodule status",
    "git remote -v",
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, false, command);
  }
});

test("Git branch, worktree, submodule, and remote mutations are classified as writes", () => {
  for (const command of [
    "git -C /tmp/outside branch -D feature",
    "git -C /tmp/outside branch feature",
    "git -C /tmp/outside worktree add ../other",
    "git -C /tmp/outside submodule update --init",
    "git -C /tmp/outside remote add origin https://example.com/repo.git",
    "git -C /tmp/outside tag v1.0",
  ]) {
    const result = analyzeBashCommand({ command, cwd });
    assert.equal(result.requiresSentinel, true, command);
  }
});
