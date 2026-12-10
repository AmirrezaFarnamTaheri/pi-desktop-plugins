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
    ].join("\x00") + "\x00";
    const logs = git.parseLogRecords(logOutput);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].shortSha, "0123456");
    assert.equal(logs[0].subject, "feat: add parser test");
    // The framing is NUL because a commit message may legally contain \x1f and
    // \x1e; the old separator let such a message shift fields or inject a record.
    const tricky = git.parseLogRecords(
      [
        "a".repeat(40),
        "aaaaaaa",
        "Ada",
        "ada@example.com",
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
        "",
        "subject holding \x1f and \x1e bytes",
        "body with \x1f inside",
      ].join("\x00") + "\x00",
    );
    assert.equal(tricky.length, 1);
    assert.equal(tricky[0].subject, "subject holding \x1f and \x1e bytes");
    assert.equal(tricky[0].body, "body with \x1f inside");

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

// ---------------------------------------------------------------------------
// review follow-ups: prefix fidelity, project-boundary checks, stash identity,
// NUL-delimited numstat, git runner error codes, and the stash panel's failure
// states
// ---------------------------------------------------------------------------

const vm = require("node:vm");

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A DOM node stub with the handful of members the panel renderer touches. */
function domNode(tag) {
  let text = "";
  const node = {
    tagName: tag,
    className: "",
    hidden: false,
    type: "",
    placeholder: "",
    value: "",
    disabled: false,
    children: [],
    listeners: {},
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    append(...kids) {
      for (const kid of kids) node.children.push(kid);
    },
    insertBefore(child) {
      node.children.push(child);
      return child;
    },
    remove() {},
    setAttribute() {},
    querySelector() {
      return null;
    },
    addEventListener(name, handler) {
      if (!node.listeners[name]) node.listeners[name] = [];
      node.listeners[name].push(handler);
    },
  };
  Object.defineProperty(node, "textContent", {
    get() {
      return text;
    },
    set(next) {
      text = String(next ?? "");
      node.children.length = 0;
    },
  });
  return node;
}

function textOf(node, out = []) {
  if (node.textContent) out.push(node.textContent);
  for (const child of node.children || []) textOf(child, out);
  return out;
}

function findNodes(node, predicate, matches = []) {
  if (predicate(node)) matches.push(node);
  for (const child of node.children || []) findNodes(child, predicate, matches);
  return matches;
}

/**
 * Load the panel renderer without its boot call: `init()` needs a real browser
 * DOM, while the render functions only need the module's own el/emptyState/
 * grouped/toast/bridge helpers.
 */
function loadStashPanel(handler) {
  const source = fsReal.readFileSync(pathReal.join(__dirname, "..", "renderer", "panel.js"), "utf8");
  const bootless = source.replace(/\ninit\(\)\.catch\(\(error\) => \{[^}]*\}\);\s*$/, "\n");
  assert.notEqual(bootless, source, "could not strip the panel boot call from panel.js");
  const document = {
    body: domNode("body"),
    documentElement: domNode("html"),
    title: "",
    hidden: false,
    getElementById: () => null,
    createElement: (tag) => domNode(tag),
    querySelector: () => null,
    addEventListener: () => {},
  };
  document.documentElement.dataset = {};
  const calls = [];
  const window = {
    pluginBridge: {
      invoke: (channel, payload) => {
        calls.push({ channel, payload });
        return Promise.resolve(handler(channel, payload || {}));
      },
    },
  };
  // setTimeout is stubbed so toasts are never torn down mid-assertion.
  const sandbox = { window, document, console, setTimeout: () => 0 };
  vm.runInNewContext(bootless, sandbox, { filename: "panel.js" });
  assert.equal(typeof sandbox.renderStashBox, "function", "panel.js did not define renderStashBox");
  return { renderStashBox: sandbox.renderStashBox, calls, document };
}

describe("repository prefix keeps the exact directory name", () => {
  it("strips only the record terminator, not leading spaces or backslashes", () => {
    assert.equal(git.normalizeRepoPrefix(" lead/\n"), " lead/");
    assert.equal(git.normalizeRepoPrefix("a\\b/"), "a\\b/");
    assert.equal(git.normalizeRepoPrefix("sub\n"), "sub/");
    assert.equal(git.normalizeRepoPrefix("sub"), "sub/");
    assert.equal(git.normalizeRepoPrefix("\n"), "");
    assert.equal(git.normalizeRepoPrefix(""), "");
  });

  it("scopes status to a project directory whose name starts with a space", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, " lead", "x.txt"), "x\n");
      writeFile(pathReal.join(repo, "lead", "y.txt"), "y\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, " lead", "x.txt"), "changed\n");
      fsReal.appendFileSync(pathReal.join(repo, "lead", "y.txt"), "changed\n");

      await withWorkspace(pathReal.join(repo, " lead"), async () => {
        const status = await plugin.onPanelInvoke("git.status", {});
        assert.equal(status.project, " lead/");
        const paths = [...status.staged, ...status.unstaged, ...status.untracked].map((entry) => entry.path);
        assert.deepEqual(paths, [" lead/x.txt"], "status scoped to the sibling directory");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("numstat parsing", () => {
  it("reads NUL-delimited rename fields and decodes each path", () => {
    const files = git.parseNumstat(
      "1\t0\tarrowX.txt\u00000\t0\t\u0000docs/old name.md\u0000docs/new name.md\u0000",
    );
    assert.deepEqual(files[0], { path: "arrowX.txt", origPath: null, additions: 1, deletions: 0, binary: false });
    assert.deepEqual(files[1], {
      path: "docs/new name.md",
      origPath: "docs/old name.md",
      additions: 0,
      deletions: 0,
      binary: false,
    });
  });

  it("does not read a plain 'arrow => name.txt' as a rename and unquotes C-quoted paths", () => {
    const [plain] = git.parseNumstat("1\t2\tarrow => name.txt\u0000");
    assert.equal(plain.path, "arrow => name.txt");
    assert.equal(plain.origPath, null);
    const [quoted] = git.parseNumstat('1\t2\t"docs/\\344\\270\\255.md"\u0000');
    assert.equal(quoted.path, "docs/中.md");
  });

  it("keeps rename counts on a real repository through --numstat -z", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "docs", "a b.md"), "one\ntwo\n");
      writeFile(pathReal.join(repo, "other", "placeholder.txt"), "p\n");
      commitAll(repo, "init");
      gitIn(repo, "mv", "docs/a b.md", "other/c d.md");
      commitAll(repo, "rename");

      await withWorkspace(repo, async () => {
        const shown = await plugin.onPanelInvoke("git.show", { ref: "HEAD" });
        const renamed = shown.files.find((file) => file.status === "R");
        assert.ok(renamed, "the rename was not reported");
        assert.equal(renamed.path, "other/c d.md");
        assert.equal(renamed.origPath, "docs/a b.md");
        assert.equal(typeof renamed.additions, "number", "rename counts were lost");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("git runner error codes", () => {
  it("reports a missing git executable as GIT_FAILED", async () => {
    const runner = require("../git-runner.cjs");
    const empty = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), "gitlens-no-git-"));
    const savedPath = process.env.PATH;
    const savedPathCased = process.env.Path;
    try {
      process.env.PATH = empty;
      process.env.Path = empty;
      await assert.rejects(
        () => runner.runGit(empty, ["--version"]),
        (error) => error.name === "GitError" && error.code === "GIT_FAILED",
      );
    } finally {
      if (savedPath !== undefined) process.env.PATH = savedPath;
      if (savedPathCased !== undefined) process.env.Path = savedPathCased;
      fsReal.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("paths must resolve inside the open project", () => {
  it("refuses a Changes filter path that names a file outside the project", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "changed\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "changed\n");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        for (const path of ["root.txt", "sub/../root.txt", "subway/a.txt"]) {
          await assert.rejects(
            () => plugin.onPanelInvoke("git.status", { path }),
            (error) => error.code === "INVALID_ARGUMENT" && /inside the open project/.test(error.message),
            `path ${path} was accepted from the project`,
          );
        }
        const inside = await plugin.onPanelInvoke("git.status", { path: "sub/a.txt" });
        const paths = [...inside.staged, ...inside.unstaged, ...inside.untracked].map((entry) => entry.path);
        assert.deepEqual(paths, ["sub/a.txt"]);
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses to blame a file outside the project", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        await assert.rejects(
          () => plugin.onPanelInvoke("git.blame", { path: "root.txt" }),
          (error) => error.code === "INVALID_ARGUMENT" && /inside the open project/.test(error.message),
        );
        const inside = await plugin.onPanelInvoke("git.blame", { path: "sub/a.txt" });
        assert.equal(inside.ok, true);
        assert.equal(inside.path, "sub/a.txt");
      });
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("mutations revalidate the repository they write to", () => {
  it("commits into the repository initialised inside the project, not the cached parent", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      const workspacePath = pathReal.join(repo, "sub");

      await withWorkspace(workspacePath, async () => {
        // Warm the 30 s cache while `sub` is still only a directory of the parent.
        const before = await plugin.onPanelInvoke("git.status", {});
        assert.equal(before.project, "sub/");

        // A repository now lives inside the project.
        gitIn(workspacePath, "init", "-q");
        gitIn(workspacePath, "config", "user.email", "sub@example.com");
        gitIn(workspacePath, "config", "user.name", "Sub");
        gitIn(workspacePath, "config", "commit.gpgsign", "false");

        const result = await plugin.onPanelInvoke("git.commit", { message: "nested init", stage: "project" });
        // Windows runners keep TEMP under an 8.3 short name (RUNNER~1) while git
        // reports the long form. Compare canonical paths — and use the native
        // resolver, because the JS one leaves short names in place.
        assert.equal(
          fsReal.realpathSync.native(pathReal.resolve(result.repo)).toLowerCase(),
          fsReal.realpathSync.native(pathReal.resolve(workspacePath)).toLowerCase(),
          "the commit used the cached parent repository",
        );
        assert.equal(result.project, null);
      });

      assert.equal(gitIn(repo, "log", "-1", "--format=%s").trim(), "init", "the parent repository was committed to");
      assert.equal(gitIn(pathReal.join(repo, "sub"), "log", "-1", "--format=%s").trim(), "nested init");
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("a commit never carries changes from outside the project", () => {
  it("refuses to commit while the index holds a staged outside-project file", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "outside\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "inside\n");
      gitIn(repo, "add", "root.txt");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        for (const stage of ["project", "tracked"]) {
          await assert.rejects(
            () => plugin.onPanelInvoke("git.commit", { message: `via ${stage}`, stage }),
            (error) =>
              error.code === "INVALID_ARGUMENT" &&
              /outside the open project/.test(error.message) &&
              /root\.txt/.test(error.message),
            `stage: ${stage} committed the whole index`,
          );
        }
      });

      assert.equal(gitIn(repo, "log", "-1", "--format=%s").trim(), "init", "the outside file was committed");
      assert.ok(
        gitIn(repo, "diff", "--cached", "--name-only").includes("root.txt"),
        "the outside file was unstaged by the refusal",
      );
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses a stage path that only looks like it is inside the project", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "outside\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "inside\n");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        await assert.rejects(
          () => plugin.onPanelInvoke("git.commit", { message: "sneaky", stage: ["sub/../root.txt"] }),
          (error) => error.code === "INVALID_ARGUMENT" && /inside the open project/.test(error.message),
        );
      });

      assert.equal(gitIn(repo, "log", "-1", "--format=%s").trim(), "init");
      assert.equal(gitIn(repo, "diff", "--cached", "--name-only").trim(), "", "the outside file was staged");
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("stash identity and stash scope", () => {
  it("acts on the stash the renderer named, not on whatever moved into that index", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "outside\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "inside\n");

      let mine = null;
      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        const pushed = await plugin.onPanelInvoke("git.stash", { action: "push" });
        assert.equal(pushed.created, true);
        mine = pushed.stashes[0];
        assert.ok(mine.sha, "stash rows carry no sha to identify them");

        // Another terminal pushes a stash: every row index shifts.
        fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "other terminal\n");
        gitIn(repo, "stash", "push", "-m", "from terminal");

        const listed = await plugin.onPanelInvoke("git.stash", { action: "list" });
        assert.equal(listed.stashes.length, 2);
        assert.notEqual(listed.stashes[0].sha, mine.sha, "the stale index still names our stash");

        // The stale index and the sha disagree: refuse instead of popping the
        // stash that now happens to sit at index 0.
        await assert.rejects(
          () => plugin.onPanelInvoke("git.stash", { action: "pop", index: 0, sha: mine.sha }),
          (error) => error.code === "INVALID_ARGUMENT" && /stash list changed/.test(error.message),
        );
        assert.equal((await plugin.onPanelInvoke("git.stash", { action: "list" })).stashes.length, 2);

        // The identity alone still resolves to the right row.
        const popped = await plugin.onPanelInvoke("git.stash", { action: "pop", sha: mine.sha });
        assert.equal(popped.sha, mine.sha);
        assert.equal(popped.index, 1);
        assert.equal(popped.stashes.length, 1);
      });

      assert.match(fsReal.readFileSync(pathReal.join(repo, "sub", "a.txt"), "utf8"), /inside/);
      assert.match(gitIn(repo, "stash", "list"), /from terminal/, "the other terminal's stash was popped");
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses to pop or drop a stash that would restore files outside the project", async () => {
    const repo = makeRepo();
    try {
      writeFile(pathReal.join(repo, "root.txt"), "root\n");
      writeFile(pathReal.join(repo, "sub", "a.txt"), "a\n");
      commitAll(repo, "init");
      fsReal.appendFileSync(pathReal.join(repo, "root.txt"), "outside\n");
      fsReal.appendFileSync(pathReal.join(repo, "sub", "a.txt"), "inside\n");
      // A whole-repository stash, as another terminal (or an older build) makes it.
      gitIn(repo, "stash", "push", "-m", "whole repo");

      await withWorkspace(pathReal.join(repo, "sub"), async () => {
        const listed = await plugin.onPanelInvoke("git.stash", { action: "list" });
        const target = listed.stashes[0];
        for (const action of ["pop", "drop"]) {
          await assert.rejects(
            () => plugin.onPanelInvoke("git.stash", { action, sha: target.sha }),
            (error) =>
              error.code === "INVALID_ARGUMENT" &&
              /outside the open project/.test(error.message) &&
              /root\.txt/.test(error.message),
            `${action} touched a stash that holds files outside the project`,
          );
        }
      });

      assert.equal(gitIn(repo, "stash", "list").trim().split("\n").length, 1, "the stash was dropped anyway");
      assert.equal(gitIn(repo, "status", "--porcelain=v1").trim(), "", "the worktree was changed by a refused pop");
    } finally {
      fsReal.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("stash panel failure states", () => {
  it("reports a failed stash list with a retry instead of claiming there are none", async () => {
    let mode = "fail";
    const panel = loadStashPanel((channel, payload) => {
      if (payload.action === "list") {
        return mode === "fail"
          ? Promise.reject(new Error("stash list failed"))
          : Promise.resolve({ ok: true, stashes: [] });
      }
      return Promise.resolve({ ok: true, stashes: [] });
    });
    const pane = domNode("div");
    panel.renderStashBox(pane, () => {});
    await tick();

    let text = textOf(pane).join(" | ");
    assert.doesNotMatch(text, /No stashes\./, "a failed read rendered the empty state");
    assert.match(text, /stash list failed/, "the failure reason was dropped");

    const retry = findNodes(pane, (node) => node.textContent === "Retry" && (node.listeners.click || []).length)[0];
    assert.ok(retry, "a failed stash list has no retry control");

    mode = "ok";
    retry.listeners.click[0]();
    await tick();
    text = textOf(pane).join(" | ");
    assert.match(text, /No stashes\./, "a successful empty read did not render the empty state");
    assert.doesNotMatch(text, /stash list failed/);
  });

  it("sends the stash identity, refreshes Changes and keeps the error after a failed pop", async () => {
    let refreshes = 0;
    const panel = loadStashPanel((channel, payload) => {
      if (payload.action === "list") {
        return Promise.resolve({
          ok: true,
          stashes: [{ ref: "stash@{0}", sha: "0123456789abcdef", message: "wip" }],
        });
      }
      if (payload.action === "pop") return Promise.reject(new Error("conflict in sub/a.txt"));
      return Promise.resolve({ ok: true, stashes: [] });
    });
    const pane = domNode("div");
    panel.renderStashBox(pane, () => {
      refreshes += 1;
    });
    await tick();
    assert.equal(refreshes, 0);

    const pop = findNodes(pane, (node) => node.textContent === "Pop" && (node.listeners.click || []).length)[0];
    assert.ok(pop, "no pop button was rendered");
    pop.listeners.click[0]();
    await tick();
    await tick();

    const popCall = panel.calls.filter((call) => call.payload.action === "pop").pop();
    assert.ok(popCall, "pop was never invoked");
    assert.equal(popCall.payload.sha, "0123456789abcdef", "the renderer did not send the stash identity");
    assert.equal(refreshes, 1, "Changes were not refreshed after a failed mutation");
    const text = textOf(pane).join(" | ");
    assert.match(text, /conflict in sub\/a\.txt/, "the error did not stay visible on the panel");
  });
});
