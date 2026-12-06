"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const git = require("../git.js");
const plugin = require("../main.js");

describe("pi.gitlens git helpers & parsers", () => {
  it("validates relative paths, git refs, and branch names", () => {
    assert.equal(git.isSafeRelativePath("src/app.js"), true);
    assert.equal(git.isSafeRelativePath("/etc/passwd"), false);
    assert.equal(git.isSafeRelativePath("../secret"), false);

    assert.equal(git.isSafeRef("HEAD~1"), true);
    assert.equal(git.isSafeRef("feature/foo"), true);
    assert.equal(git.isSafeRef("--upload-pack=evil"), false);
    assert.equal(git.isSafeRef("bad ref"), false);

    assert.equal(git.isSafeBranchName("feat/ui-fix"), true);
    assert.equal(git.isSafeBranchName("HEAD"), false);
    assert.equal(git.isSafeBranchName("-bad"), false);
    assert.equal(git.isSafeBranchName("a..b"), false);
  });

  it("parses status porcelain, log records, and blame porcelain", () => {
    const status = git.parseStatusPorcelain(
      [
        "## main...origin/main [ahead 2, behind 1]",
        "M  staged.js",
        " M unstaged.js",
        "?? untracked.txt",
        "UU conflict.js",
      ].join("\n"),
    );
    assert.equal(status.branch, "main");
    assert.equal(status.upstream, "origin/main");
    assert.equal(status.ahead, 2);
    assert.equal(status.behind, 1);
    assert.equal(status.staged.length, 1);
    assert.equal(status.unstaged.length, 1);
    assert.equal(status.untracked.length, 1);
    assert.equal(status.conflicts.length, 1);

    const logOutput =
      [
        "0123456789abcdef0123456789abcdef01234567",
        "0123456",
        "Ada",
        "ada@example.com",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        "HEAD -> main",
        "feat: add parser test",
        "Details here",
      ].join("\x1f") + "\x1e";
    const logs = git.parseLogRecords(logOutput);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].shortSha, "0123456");
    assert.equal(logs[0].subject, "feat: add parser test");

    const blame = git.parseBlameLinePorcelain(
      [
        "0123456789abcdef0123456789abcdef01234567 1 1 1",
        "author Ada",
        "author-mail <ada@example.com>",
        "author-time 1700000000",
        "summary init",
        "\tconst x = 1;",
      ].join("\n"),
    );
    assert.equal(blame.length, 1);
    assert.equal(blame[0].author, "Ada");
    assert.equal(blame[0].content, "const x = 1;");
  });
});

describe("pi.gitlens plugin lifecycle & panel state", () => {
  it("registers localized commands, handles git.state, and unloads cleanly", async () => {
    const prevPi = globalThis.pi;
    const commands = new Map();
    const toasts = [];

    globalThis.pi = {
      app: {
        getLocale: async () => "zh-CN",
        getAppearance: async () => ({ base: "dark", locale: "zh-CN" }),
      },
      commands: {
        register: async (c) => commands.set(c.id, c),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        showToast: async (msg) => toasts.push(msg),
      },
      workspace: {
        get: async () => null,
      },
    };

    try {
      await plugin.onLoad();
      assert.equal(commands.size, 5);
      await commands.get("gitlens.openBranches").run();
      assert.equal(toasts.length, 1);

      const state = await plugin.onPanelInvoke("git.state", {});
      assert.equal(state.ok, true);
      assert.equal(state.state.view, "branches");
      assert.equal(state.appearance.base, "dark");

      await assert.rejects(() => plugin.onPanelInvoke("git.nope", {}), /unsupported panel channel/);
    } finally {
      await plugin.onUnload();
      assert.equal(commands.size, 0);
      globalThis.pi = prevPi;
    }
  });
});


describe("canonical status and non-repository regression tests", () => {
  it("reports a file changed in both the index and worktree in both categories", () => {
    const status = git.parseStatusPorcelain("MM both.js\n");
    assert.equal(status.staged[0].path, "both.js");
    assert.equal(status.unstaged[0].path, "both.js");
  });
  it("handles literal arrows, Unicode, and rename origins in NUL status", () => {
    const status = git.parseStatusPorcelain("?? literal -> 名字.js\0R  new.js\0old.js\0");
    assert.equal(status.untracked[0].path, "literal -> 名字.js");
    assert.deepEqual(status.entries[1], { x: "R", y: " ", path: "new.js", origPath: "old.js" });
  });
  it("keeps the workspace identity when the folder is not a Git repository", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gitlens-nonrepo-"));
    const prevPi = globalThis.pi;
    globalThis.pi = {
      workspace: { get: async () => ({ path: folder, name: "plain folder" }) },
      app: { getAppearance: async () => ({ base: "light", locale: "en" }) },
    };
    try {
      const state = await plugin.onPanelInvoke("git.state", {});
      assert.equal(state.workspace.path, folder);
      assert.equal(state.repoRoot, null);
      const runner = require("../git-runner.cjs");
      assert.deepEqual(runner.workspaceChanges(folder), { repo: false, changes: Object.create(null), errorCode: null });
    } finally { globalThis.pi = prevPi; fs.rmSync(folder, { recursive: true, force: true }); }
  });
});
