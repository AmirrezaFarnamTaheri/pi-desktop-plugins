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

// ---------------------------------------------------------------------------
// real-repository regressions: command titles, project scoping, path encoding,
// root caching, rename counts, blame range, path length, stash + view surfaces
// ---------------------------------------------------------------------------

const { execFileSync } = require("node:child_process");
const fsReal = require("node:fs");
const os = require("node:os");
const pathReal = require("node:path");

function gitIn(cwd, ...args) {
  return execFileSync("git", ["-c", "core.quotepath=false", "-C", cwd, ...args], {
    encoding: "utf8",
  });
}

function makeRepo() {
  const root = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), "gitlens-repo-"));
  gitIn(root, "init", "-q");
  gitIn(root, "config", "user.email", "lens@example.com");
  gitIn(root, "config", "user.name", "Git Lens");
  gitIn(root, "config", "commit.gpgsign", "false");
  gitIn(root, "config", "core.autocrlf", "false");
  return root;
}

function writeFile(file, text) {
  fsReal.mkdirSync(pathReal.dirname(file), { recursive: true });
  fsReal.writeFileSync(file, text);
}

function commitAll(repo, message) {
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", message);
}

/** Point the plugin at one workspace and always clean the root cache after. */
async function withWorkspace(workspacePath, run, ui = {}) {
  const prevPi = globalThis.pi;
  globalThis.pi = {
    app: {
      getLocale: async () => "en-US",
      getAppearance: async () => ({ base: "dark", locale: "en-US" }),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { showToast: async () => {}, ...ui },
    workspace: {
      get: async () => ({ path: workspacePath, name: pathReal.basename(workspacePath) }),
    },
  };
  try {
    return await run();
  } finally {
    plugin.__test.invalidateRepoContext();
    globalThis.pi = prevPi;
  }
}

describe("command titles never register empty", () => {
  it("falls back to English when a localisation is missing", () => {
    const { commandTitle } = plugin.__test;
    assert.equal(commandTitle("Git Lens: Open", undefined, true), "Git Lens: Open");
    assert.equal(commandTitle("Git Lens: Open", "", true), "Git Lens: Open");
    assert.equal(commandTitle("Git Lens: Open", "Git Lens: 打开", true), "Git Lens: 打开");
    assert.equal(commandTitle("Git Lens: Open", "Git Lens: 打开", false), "Git Lens: Open");
    assert.equal(commandTitle(undefined, undefined, true), "Git Lens");
  });

  it("registers a non-empty title for every command in en-US and zh-CN", async () => {
    for (const locale of ["en-US", "zh-CN"]) {
      const commands = new Map();
      const prevPi = globalThis.pi;
      globalThis.pi = {
        app: { getLocale: async () => locale, getAppearance: async () => ({ base: "dark" }) },
        commands: {
          register: async (command) => commands.set(command.id, command),
          unregister: async (id) => commands.delete(id),
        },
        ui: { showToast: async () => {} },
        workspace: { get: async () => null },
      };
      try {
        await plugin.onLoad();
        assert.equal(commands.size, 5);
        for (const [id, command] of commands) {
          assert.equal(typeof command.title, "string", `${id} registered with no title (${locale})`);
          assert.ok(command.title.trim().length > 0, `${id} has a blank title (${locale})`);
        }
        if (locale === "zh-CN") {
          assert.match(commands.get("gitlens.open").title, /[\u4e00-\u9fff]/);
        } else {
          assert.equal(commands.get("gitlens.open").title, "Git Lens: Open");
        }
      } finally {
        await plugin.onUnload();
        globalThis.pi = prevPi;
      }
    }
  });
});

describe("operations stay inside the opened project", () => {
  it("scopes status to the project prefix when it is a repository subdirectory", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "changed\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "changed\n");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        const status = await plugin.onPanelInvoke("git.status", {});
        assert.equal(status.project, "sub/");
        const paths = [...status.staged, ...status.unstaged, ...status.untracked].map((e) => e.path);
        assert.deepEqual(paths, ["sub/a.txt"]);
        assert.ok(!paths.includes("root.txt"), "status leaked a file outside the project");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses a bare add -A outside the project root and stages only inside it on request", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "changed\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "changed\n");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        await assert.rejects(
          () => plugin.onPanelInvoke("git.commit", { message: "unsafe" }),
          (error) => error.code === "INVALID_ARGUMENT" && /subdirectory/.test(error.message),
        );
        const staged = await plugin.onPanelInvoke("git.commit", { message: "scoped", stage: "project" });
        assert.equal(staged.ok, true);
        assert.equal(staged.project, "sub/");
      });

      const porcelain = gitIn(repo, "status", "--porcelain=v1");
      assert.match(porcelain, /^\s?M root\.txt$/m, "a file outside the project was committed or staged");
      assert.ok(!/a\.txt/.test(porcelain), "the project file should be committed, not pending");
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps changes outside the project in the worktree when stashing", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "changed\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "changed\n");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        const pushed = await plugin.onPanelInvoke("git.stash", { action: "push" });
        assert.equal(pushed.created, true);
        assert.equal(pushed.stashes.length, 1);
      });
      const porcelain = gitIn(repo, "status", "--porcelain=v1");
      assert.match(porcelain, /^\s?M root\.txt$/m, "stash push swallowed a file outside the project");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        const popped = await plugin.onPanelInvoke("git.stash", { action: "pop", index: 0 });
        assert.equal(popped.stashes.length, 0);
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("non-ASCII paths round-trip", () => {
  it("returns readable paths from git.show and accepts them in git.diff / git.blame", async () => {
    const repo = makeRepo();
    const relative = "docs/中文文件.md";
    try {
      writeFile(pathReal.join(repo, "docs", "中文文件.md"), "第一行\n第二行\n");
      commitAll(repo, "add unicode file");
      fsReal.appendFileSync(pathReal.join(repo, "docs", "中文文件.md"), "第三行\n");

      await withWorkspace(repo, async () => {
        const shown = await plugin.onPanelInvoke("git.show", { ref: "HEAD" });
        assert.equal(shown.files.length, 1);
        const shownPath = shown.files[0].path;
        assert.equal(shownPath, relative);
        assert.ok(!shownPath.includes("\\"), `path came back octal-escaped: ${shownPath}`);
        assert.ok(!shownPath.startsWith('"'), `path came back quoted: ${shownPath}`);

        const diff = await plugin.onPanelInvoke("git.diff", { path: shownPath, patch: true });
        assert.equal(diff.files.length, 1);
        assert.ok(diff.patch && diff.patch.includes("第三行"), "diff patch did not carry the file body");

        const blame = await plugin.onPanelInvoke("git.blame", { path: shownPath });
        assert.equal(blame.ok, true);
        assert.ok(blame.lines.length >= 2);
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("repository root caching", () => {
  it("resolves the root once for repeated calls and re-resolves after invalidation", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "a.txt"), "a\n");
      commitAll(repo, "init");
      await withWorkspace(repo, async () => {
        const { repoContextStats, invalidateRepoContext } = plugin.__test;
        const before = repoContextStats.resolves;
        await plugin.onPanelInvoke("git.status", {});
        await plugin.onPanelInvoke("git.log", {});
        await plugin.onPanelInvoke("git.state", {});
        assert.equal(repoContextStats.resolves - before, 1, "the root was re-resolved per call");
        invalidateRepoContext();
        await plugin.onPanelInvoke("git.status", {});
        assert.equal(repoContextStats.resolves - before, 2, "invalidation did not force a re-resolve");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("rename counts and blame range", () => {
  it("joins --numstat rename paths to --name-status rows", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "docs", "with space.md"), "one\ntwo\n");
      commitAll(repo, "add file");
      gitIn(repo, "mv", "docs/with space.md", "docs/with space renamed.md");
      commitAll(repo, "rename file");

      await withWorkspace(repo, async () => {
        const shown = await plugin.onPanelInvoke("git.show", { ref: "HEAD" });
        assert.equal(shown.files.length, 1);
        const [file] = shown.files;
        assert.equal(file.status, "R");
        assert.equal(file.path, "docs/with space renamed.md");
        assert.equal(file.origPath, "docs/with space.md");
        assert.equal(typeof file.additions, "number", "rename row has no additions");
        assert.equal(typeof file.deletions, "number", "rename row has no deletions");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reports the line range git actually returned", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "src", "app.js"), "one\ntwo\nthree\nfour\nfive\n");
      commitAll(repo, "init");
      await withWorkspace(repo, async () => {
        const openEnded = await plugin.onPanelInvoke("git.blame", { path: "src/app.js", startLine: 3 });
        assert.equal(openEnded.startLine, 3);
        assert.equal(openEnded.endLine, 5, "open-ended blame reported a wrong endLine");

        const inverted = await plugin.onPanelInvoke("git.blame", { path: "src/app.js", startLine: 5, endLine: 2 });
        assert.equal(inverted.startLine, 5);
        assert.equal(inverted.endLine, 5);
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("handle validation", () => {
  it("rejects an over-long path with INVALID_ARGUMENT instead of a spawn error", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "a.txt"), "a\n");
      commitAll(repo, "init");
      await withWorkspace(repo, async () => {
        await assert.rejects(
          () => plugin.onPanelInvoke("git.blame", { path: "a".repeat(1_000_000) }),
          (error) => error.code === "INVALID_ARGUMENT" && /at most/.test(error.message),
        );
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("command effects are visible", () => {
  it("reveals the work panel and logs a refused toast instead of failing silently", async () => {
    const recorded = [];
    const warnings = [];
    const commands = new Map();
    const prevPi = globalThis.pi;
    const prevWarn = console.warn;
    globalThis.pi = {
      app: { getLocale: async () => "en-US", getAppearance: async () => ({ base: "dark" }) },
      commands: {
        register: async (command) => commands.set(command.id, command),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        showToast: async () => {
          const error = new Error("PermissionError: ui.showToast refused");
          error.code = "PERMISSION_DENIED";
          throw error;
        },
        revealView: async (input) => recorded.push(input),
      },
      workspace: { get: async () => null },
    };
    console.warn = (message) => warnings.push(String(message));
    try {
      await plugin.onLoad();
      const result = await commands.get("gitlens.openBranches").run();
      assert.equal(result.ok, true);
      assert.equal(result.revealed, true);
      assert.equal(result.toastShown, false);
      assert.deepEqual(recorded, [{ viewId: "git" }]);
      assert.ok(
        warnings.some((line) => /showToast failed/.test(line)),
        "a refused toast was swallowed without a log line",
      );
      assert.ok(result.note && result.note.length > 0);
    } finally {
      console.warn = prevWarn;
      await plugin.onUnload();
      globalThis.pi = prevPi;
    }
  });

  it("wires every renderer bridge channel, including git.stash", () => {
    const rendererSource = fsReal.readFileSync(
      pathReal.join(__dirname, "..", "renderer", "panel.js"),
      "utf8",
    );
    const mainSource = fsReal.readFileSync(pathReal.join(__dirname, "..", "main.js"), "utf8");
    const channels = new Set();
    for (const match of rendererSource.matchAll(/bridge\("([a-z]+\.[a-zA-Z]+)"/g)) channels.add(match[1]);
    assert.ok(channels.has("git.stash"), "the renderer never calls git.stash");
    for (const channel of channels) {
      assert.ok(
        mainSource.includes(`case "${channel}":`),
        `renderer channel ${channel} has no onPanelInvoke handler`,
      );
    }
    assert.match(rendererSource, /bridge\("git\.stash", \{ action: "list" \}\)/);
    assert.match(rendererSource, /\{ action: "push" \}/);
    assert.match(rendererSource, /runStash\("pop"/);
    assert.match(rendererSource, /runStash\("drop"/);
  });
});
