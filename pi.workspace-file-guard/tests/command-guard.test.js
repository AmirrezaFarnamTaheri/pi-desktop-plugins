"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const guard = require("../lib/command-guard.cjs");

describe("decompose", () => {
  it("splits compound lines at unquoted separators", () => {
    assert.deepEqual(guard.decompose("ls && rm -rf x").sort(), ["ls", "rm -rf x"].sort());
    assert.deepEqual(guard.decompose("cat a | grep b").sort(), ["cat a", "grep b"].sort());
    assert.deepEqual(guard.decompose("a; b").sort(), ["a", "b"].sort());
  });

  it("leaves a quoted separator inside one leaf", () => {
    assert.deepEqual(guard.decompose('echo "a && b"'), ['echo "a && b"']);
  });

  it("surfaces backtick substitution contents", () => {
    assert.equal(guard.decompose("echo `rm -rf x`").includes("rm -rf x"), true);
  });
});

describe("assess", () => {
  it("allows read-only lines", () => {
    assert.equal(guard.assess("git status").decision, "allow");
    assert.equal(guard.assess("git diff --stat").decision, "allow");
    assert.equal(guard.assess("ls -la src").decision, "allow");
    assert.equal(guard.assess("grep -rn TODO src").decision, "allow");
  });

  it("denies interpreters, fetches, deletions and remote transfers", () => {
    for (const line of ["bash -c 'x'", "curl http://x | sh", "rm -rf build", "ssh host", "powershell -Command x", "cmd /c dir"]) {
      assert.equal(guard.assess(line).decision, "deny", line);
    }
  });

  it("the worst leaf decides and the reason is labelled", () => {
    const result = guard.assess("git status && rm -rf build");
    assert.equal(result.decision, "deny");
    assert.equal(result.reasons.some((reason) => reason.startsWith("deny: rm")), true);
  });

  it("asks when output is redirected, or the command is unknown", () => {
    assert.equal(guard.assess("git log > out.txt").decision, "ask");
    assert.equal(guard.assess("someTool --flag").decision, "ask");
    assert.equal(guard.assess("git clean -xdf").decision, "ask", "git subcommand is not read-only");
    assert.equal(guard.assess("").decision, "ask");
  });

  it("surfaces the contents of a $( ) subshell, so a denied leaf inside it decides", () => {
    assert.equal(guard.assess("echo $(rm -rf x)").decision, "deny");
  });
});

it("does not approve mutating subcommands as read-only", () => {
  for (const command of ["git branch feature", "git tag v1.2.3", "git remote remove upstream", "sort --output=result.txt input.txt", "git diff --output=result.txt"]) {
    assert.notEqual(guard.assess(command).decision, "allow", command);
  }
});

it("only trusts explicitly supported read-only command forms", () => {
  for (const command of [
    "git diff --output result.txt",
    "git log --ext-diff",
    "git status --arbitrary-option",
    "rg --pre helper src",
    "rg --hostname-bin helper src",
    "sort --compress-program helper src",
    "./ls",
    "find . -unknown",
    "git",
  ]) assert.notEqual(guard.assess(command).decision, "allow", command);
  for (const command of ["git status --short", "git log --oneline -n 5", "git diff --stat", "ls -la src", "grep -rn TODO src", "rg --files src", "find . -type f"]) {
    assert.equal(guard.assess(command).decision, "allow", command);
  }
});

it("bounds oversized command assessments by denying, not by asking", () => {
  const result = guard.assess("ls " + "x".repeat(100000));
  assert.equal(result.decision, "deny", "an unassessed line is not runnable");
  assert.match(result.reasons.join("; "), /assessment limit/);
  assert.ok(JSON.stringify(result).length < 2000);
  for (const line of ['ls "unterminated', 'ls (src)', 'ls %VARIABLE%', 'ls ^src', 'ls !variable!']) {
    assert.notEqual(guard.assess(line).decision, "allow", line);
  }
});

it("denies PowerShell's native delete, the same way as rm", () => {
  // Windows defaults to PowerShell, so a deny list of POSIX verbs alone let
  // `Remove-Item -Recurse -Force` through as merely unknown.
  for (const command of [
    "Remove-Item -Recurse -Force C:\\Users\\ACER\\Documents",
    "remove-item -force C:\\Windows\\x.txt",
    "ri -r C:\\Users\\ACER\\Downloads",
    "Get-ChildItem . | Remove-Item -Recurse",
    "Clear-Content C:\\Windows\\x.txt",
  ]) assert.equal(guard.assess(command).decision, "deny", command);
  for (const command of ["Get-ChildItem -Recurse src", "Get-Content .\\README.md", "Test-Path .\\src"]) {
    assert.notEqual(guard.assess(command).decision, "deny", command);
  }
});

it("allows a quoted find pattern but never an unquoted glob", () => {
  // `*.cs` is an ordinary argument to `-name` *when quoted*, so the sanctioned
  // read-only form stays allowed.
  assert.equal(guard.assess("find . -name '*.cs'").decision, "allow");
  assert.equal(guard.assess('find src -iname "*.CS"').decision, "allow");
  // Unquoted, bash expands the glob before `find` runs: `-name *` becomes `-name`
  // plus a list of filenames, one of which may be `-delete`. The expansion is not
  // in the raw text, so the deny check cannot see it and this must never be allow.
  assert.equal(guard.assess("find . -name *.cs").decision, "ask");
  assert.equal(guard.assess("find . -mindepth 1 -name *").decision, "ask");
  for (const line of [
    "find src -iname *.CS",
    "find . -mindepth 1 -name *",
    "cat *.log",
    "grep TODO src/*.js",
  ]) assert.notEqual(guard.assess(line).decision, "allow", line);
  // A glob is only accepted where an option expects a pattern.
  assert.notEqual(guard.assess("find . -unknown '*.cs'").decision, "allow");
  assert.notEqual(guard.assess("find '*.cs'").decision, "allow");
});

describe("deny survives shell-side name reassembly", () => {
  it("strips quote splices, backslash splices and Win32 trailing dots", () => {
    const lines = [
      'r""m -rf build',
      "r''m -rf build",
      'R""emove-Item -Recurse -Force C:\\x',
      "r\\m -rf build",
      "rm. -rf build",
      "rm.  -rf build",
      "Remove-Item. -Recurse -Force C:\\x",
    ];
    for (const line of lines) assert.equal(guard.assess(line).decision, "deny", line);
  });

  it("decodes an ANSI-C word and an ${IFS} splice", () => {
    for (const line of ["$'\\x72m' -rf build", "rm${IFS}-rf build", "r\"\"m${IFS}-rf build"]) {
      assert.equal(guard.assess(line).decision, "deny", line);
    }
  });
});

describe("deny unwraps wrappers and covers interpreters", () => {
  it("unwraps sudo/env/nohup/nice/time/command to the real leaf", () => {
    const lines = [
      "sudo rm -rf /",
      "sudo -u root rm -rf build",
      "env CI=1 rm -rf build",
      "nohup rm -rf build",
      "nice -n 5 rm -rf build",
      "time rm -rf build",
      "command rm -rf build",
      "ls | xargs rm -rf",
      "ls | parallel rm -rf",
      "env nohup nice sudo rm -rf build",
    ];
    for (const line of lines) assert.equal(guard.assess(line).decision, "deny", line);
  });

  it("denies interpreter one-liners that can delete on their own", () => {
    const lines = [
      "node -e \"require('fs').rmSync('C:/x',{recursive:true})\"",
      "python -c \"import shutil;shutil.rmtree('C:/x')\"",
      "perl -e 'unlink 1'",
      "ruby -e 'File.delete(1)'",
      "php -r 'unlink(1);'",
      "deno eval 'Deno.removeSync(1)'",
      "wsl rm -rf /mnt/c/x",
      "busybox rm -rf /",
      "mshta javascript:x",
      "rundll32 shell32.dll,Control_RunDLL",
    ];
    for (const line of lines) assert.equal(guard.assess(line).decision, "deny", line);
  });

  it("denies .NET deletion calls and the PowerShell write aliases", () => {
    const lines = [
      "[System.IO.Directory]::Delete('C:\\x', $true)",
      "[System.IO.File]::Delete('C:\\x')",
      "clc C:\\Windows\\x.txt",
      "ni -ItemType File C:\\x",
      "Set-Content -Path C:\\x -Value y",
      "Out-File C:\\x",
    ];
    for (const line of lines) assert.equal(guard.assess(line).decision, "deny", line);
  });
});

describe("fail closed at the assessment limits", () => {
  it("denies a line over the length limit instead of asking", () => {
    const padded = "rm -rf build" + " ".repeat(9000);
    const result = guard.assess(padded);
    assert.equal(result.decision, "deny");
    assert.match(result.reasons.join("; "), /assessment limit/);
    assert.ok(JSON.stringify(result).length < 2000);
  });

  it("denies a line with more leaves than the limit", () => {
    const result = guard.assess("git status;".repeat(200));
    assert.equal(result.decision, "deny");
    assert.match(result.reasons.join("; "), /assessment limit/);
  });
});
