"use strict";

/**
 * Regressions for the 0.2.0 review findings — the panel and tool edges a
 * simulator run turned up:
 *
 *   1. `budgetChars: 0` / negative used to become the 12 000 default in silence;
 *   2. `paths: [1, null, {}]` was answered with "must be an array", though an
 *      array *was* given;
 *   3. `"."` was refused as "outside the workspace root", which it is not;
 *   4. a closed workspace and a stale root got the same words, and different
 *      words from `context_pack` for the same state;
 *   5. `readContextFile` opened without `O_NOFOLLOW`, unlike the scanner;
 *   6. a declared permission the plugin could never exercise.
 *
 * The last two tests are about the working-tree read that used to run two
 * `execFileSync` spawns on the panel's hot path; they patch the child_process
 * module *before* `main.js` is required, because `shared/git.cjs` destructures
 * the two spawn functions when it loads.
 */

const child = require("node:child_process");
const realExecFileSync = child.execFileSync;
const realExecFile = child.execFile;
const spawns = { sync: 0, async: 0 };
child.execFileSync = function patchedExecFileSync(...args) {
  if (args[0] === "git") spawns.sync += 1;
  return realExecFileSync.apply(this, args);
};
child.execFile = function patchedExecFile(...args) {
  if (args[0] === "git") spawns.async += 1;
  return realExecFile.apply(this, args);
};

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main");
const git = require("../shared/git.cjs");
const { __internals } = plugin;
const tools = new Map();

const APP = "import { retry } from './retry';\n\nexport function main(argv) {\n  return retry(argv, 3);\n}\n";

function stubHost(root) {
  globalThis.pi = {
    workspace: { get: async () => (root ? { path: root } : null) },
    commands: { register: async () => {}, unregister: async () => {} },
    agent: {
      registerTool: async (tool) => {
        tools.set(tool.name, tool);
      },
      unregisterTool: async (name) => {
        tools.delete(name);
      },
    },
    ui: { revealView: async () => {} },
  };
}

function fixture(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-report-"));
  const write = (relative, body) => {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  };
  write("src/app.js", APP);
  write("src/retry.js", "export const retry = (argv, n) => n;\n");
  for (const [relative, body] of Object.entries(files)) write(relative, body);
  return root;
}

/** A fixture that is also a git repository, with one untracked file. */
function repoFixture() {
  const root = fixture();
  try {
    realExecFileSync("git", ["-C", root, "init", "-q"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch {
    return { root, isRepo: false };
  }
  fs.writeFileSync(path.join(root, "src", "fresh.js"), "export const fresh = 1;\n", "utf8");
  return { root, isRepo: true };
}

async function loadTool(root) {
  tools.clear();
  stubHost(root);
  await plugin.onLoad();
  const tool = tools.get("context_pack");
  assert.ok(tool, "context_pack is registered at load");
  return tool;
}

async function settle(root) {
  await plugin.onUnload();
  delete globalThis.pi;
  tools.clear();
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/* ------------------------------------------------------------------ the tool */

test("a budget of 0 or less is refused, not replaced by the 12 000 default", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    for (const budgetChars of [0, -5, "-40"]) {
      const result = await tool.execute({ paths: ["src/app.js"], budgetChars });
      assert.equal(result.ok, false, `budgetChars ${budgetChars} must not produce a pack`);
      assert.match(result.error, /budgetChars must be at least 1/, `budgetChars ${budgetChars} names the floor`);
      assert.equal(result.text, undefined);
    }

    // An absent budget, or one that is not a number at all, still means the
    // documented default: refusing those would break every existing caller.
    const absent = await tool.execute({ paths: ["src/app.js"] });
    assert.equal(absent.ok, true, absent.error);
    assert.equal(absent.budgetChars, 12000);
    const unnumbered = await tool.execute({ paths: ["src/app.js"], budgetChars: "a lot" });
    assert.equal(unnumbered.ok, true, unnumbered.error);
    assert.equal(unnumbered.budgetChars, 12000);
  } finally {
    await settle(root);
  }
});

test("an array with no usable strings is not reported as 'not an array'", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const junk = await tool.execute({ paths: [1, null, {}, ""] });
    const nothing = await tool.execute({ paths: [] });
    const absent = await tool.execute({});

    assert.equal(junk.ok, false);
    assert.equal(nothing.ok, false);
    assert.equal(absent.ok, false);
    assert.match(nothing.error, /non-empty array/, "an empty list is a missing list");
    assert.equal(absent.error, nothing.error, "absent and empty are one mistake");
    assert.doesNotMatch(junk.error, /non-empty array/, "the array was given; the entries were the problem");
    assert.match(junk.error, /entries must be/, `got: ${junk.error}`);
  } finally {
    await settle(root);
  }
});

test("the workspace root itself is refused for naming a directory, not an escape", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    for (const requested of [".", "./", "src/.."]) {
      const result = await tool.execute({ paths: [requested] });
      assert.equal(result.ok, false, `${requested} is not a file`);
      assert.doesNotMatch(result.error, /outside the workspace/i, `got: ${result.error}`);
      assert.match(result.error, /not the root itself/, `got: ${result.error}`);
    }

    // A path that really does escape keeps the old wording.
    const escaped = await tool.execute({ paths: ["../outside.js"] });
    assert.match(escaped.error, /outside the workspace root/);
  } finally {
    await settle(root);
  }
});

test("a closed workspace says so in the same words as the tool", async () => {
  const root = fixture();
  const other = fixture();
  try {
    // No workspace at all: one state, one message, whichever surface asks.
    tools.clear();
    stubHost(null);
    await plugin.onLoad();
    const tool = tools.get("context_pack");
    const viaTool = await tool.execute({ paths: ["src/app.js"] });
    const viaPanel = await plugin.onPanelInvoke("graph.data", {});
    assert.equal(viaTool.ok, false);
    assert.equal(viaPanel.ok, false);
    assert.equal(viaPanel.error, viaTool.error, "the panel and the tool word the same state the same way");
    assert.match(viaPanel.error, /No verified workspace/);

    // A workspace that changed under a stale request is a different state.
    stubHost(root);
    const stale = await plugin.onPanelInvoke("graph.data", { root: other });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /Workspace changed or closed/);
  } finally {
    await settle(root);
    fs.rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------ the scan reader */

test("the panel reader opens with the same no-follow guard as the scan reader", async (t) => {
  const source = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  const start = source.indexOf("async function readContextFile");
  assert.ok(start > 0, "readContextFile is where this test thinks it is");
  const body = source.slice(start, source.indexOf("finally { await fd.close(); }", start));
  // Static because the flag is not observable everywhere: Windows defines no
  // O_NOFOLLOW, so the behavioural half below cannot run there.
  assert.match(body, /O_NOFOLLOW/, "the reader must not follow a symlink swapped in after the realpath check");

  if (!fs.constants.O_NOFOLLOW) {
    t.diagnostic("this platform defines no O_NOFOLLOW; only the source half is exercised");
    return;
  }
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-report-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "private.txt"), "outside", "utf8");
    const link = path.join(root, "link.txt");
    fs.symlinkSync(path.join(outside, "private.txt"), link);
    await assert.rejects(() => __internals.readContextFile(link), /ELOOP|symbolic link/i);
  } finally {
    await settle(root);
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ---------------------------------------------------------------- the manifest */

test("no permission is declared that the plugin cannot exercise", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  const source = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  assert.match(source, /ui\.revealView/, "the view is opened the documented way");
  assert.ok(manifest.contributes.views.length > 0, "the view is still contributed");
  assert.ok(manifest.permissions.includes("ui.view"), "revealing a view needs ui.view");

  // The host gates `ui.openPanel`/`ui.closePanel` on this permission *and* on a
  // `manifest.ui.panel` html path; `ui.revealView` (what this plugin calls) is
  // gated by `ui.view`. With no panel html the permission can only ever throw.
  if (!manifest.ui || !manifest.ui.panel) {
    assert.equal(manifest.permissions.includes("ui.panel"), false, "ui.panel cannot be used without manifest.ui.panel");
    assert.equal(/ui\.openPanel/.test(source), false, "and nothing calls ui.openPanel");
  }
});

/* ------------------------------------------------------------------ the git read */

test("the panel does not spawn git synchronously", async () => {
  const { root } = repoFixture();
  try {
    tools.clear();
    stubHost(root);
    await plugin.onLoad();
    await plugin.onUnload(); // cold: every cache cleared, host still stubbed
    stubHost(root);

    spawns.sync = 0;
    spawns.async = 0;
    const result = await plugin.onPanelInvoke("graph.data", {});
    assert.equal(result.ok, true, result.error);
    assert.equal(spawns.sync, 0, "no execFileSync on the panel path");
    assert.ok(spawns.async >= 1, "the working tree is still read, just off the blocking path");
    assert.equal(result.data.isRepo === true || result.data.gitStatusError === null, true);
  } finally {
    await settle(root);
  }
});

test("a repeated working-tree read inside the short window spawns nothing", async () => {
  const { root } = repoFixture();
  try {
    spawns.async = 0;
    const first = await __internals.readGitChanges(root);
    assert.ok(spawns.async >= 1, "the first read asks git");
    const before = spawns.async;
    const second = await __internals.readGitChanges(root);
    assert.equal(spawns.async, before, "the second read inside the TTL reuses the answer");
    assert.deepEqual(second, first);
  } finally {
    await plugin.onUnload();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("the async reading agrees with the shared synchronous one", async () => {
  const { root } = repoFixture();
  try {
    const asyncReading = await __internals.readGitChanges(root);
    const syncReading = git.workspaceChanges(root, { timeoutMs: 5000 });
    // The async path is a copy of the shared transport in main.js; a difference
    // here would mean the panel shows a working tree the rest of the plugin does
    // not. `repo` is false in both when git is missing, so this holds anywhere.
    assert.equal(asyncReading.repo, syncReading.repo);
    assert.deepEqual({ ...asyncReading.changes }, { ...syncReading.changes });
    assert.equal(asyncReading.errorCode || null, syncReading.errorCode || null);
  } finally {
    await plugin.onUnload();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
