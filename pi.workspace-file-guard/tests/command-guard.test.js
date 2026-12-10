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

  it("asks on a $( ) subshell: the inner command is not decomposed yet", () => {
    // Deliberate: an unparsed construct must ask rather than be assumed safe.
    assert.equal(guard.assess("echo $(rm -rf x)").decision, "ask");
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

it("bounds oversized command assessments and refuses opaque syntax", () => {
  const result = guard.assess("ls " + "x".repeat(100000));
  assert.equal(result.decision, "ask");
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
