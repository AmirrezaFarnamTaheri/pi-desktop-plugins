"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const store = require("../src/memory-store.js");
const compose = require("../src/prompt-compose.js");
const plugin = require("../main.js");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cn.star.user-profile memory-store", () => {
  it("supports add, duplicate check, replace, remove, and limit enforcement", () => {
    const root = makeTempDir("up-store-");
    const cfg = store.saveConfig(root, { userCharLimit: 80, memoryCharLimit: 120 });

    const r1 = store.applyAction(root, cfg, {
      target: "user",
      action: "add",
      content: "User prefers TypeScript and concise answers.",
    });
    assert.equal(r1.success, true);
    assert.equal(r1.added, true);
    assert.equal(r1.current_entries.length, 1);

    const dup = store.applyAction(root, cfg, {
      target: "user",
      action: "add",
      content: "User prefers TypeScript and concise answers.",
    });
    assert.equal(dup.success, true);
    assert.equal(dup.duplicate, true);

    const over = store.applyAction(root, cfg, {
      target: "user",
      action: "add",
      content: "X".repeat(60),
    });
    assert.equal(over.success, false);
    assert.match(over.error, /exceed the limit/);
    // The rejection used to end with advice and no order. Now it names the next move,
    // and when nothing qualifies it says that instead of inventing a candidate.
    assert.match(over.error, /retireable|Retire/, "the rejection says what to do next");

    const rep = store.applyAction(root, cfg, {
      target: "user",
      action: "replace",
      old_text: "TypeScript",
      content: "User prefers Node.js.",
    });
    assert.equal(rep.success, true);
    assert.equal(rep.replaced, true);
    assert.deepEqual(rep.current_entries, ["User prefers Node.js."]);

    const rem = store.applyAction(root, cfg, {
      target: "user",
      action: "remove",
      old_text: "Node.js",
    });
    assert.equal(rem.success, true);
    assert.equal(rem.removed, true);
    assert.deepEqual(rem.current_entries, []);
  });

  it("builds prompt injection and advances nudge counter", () => {
    const root = makeTempDir("up-inject-");
    const cfg = store.saveConfig(root, { nudgeInterval: 2 });
    store.applyAction(root, cfg, { target: "user", action: "add", content: "Likes dark themes" });
    store.applyAction(root, cfg, { target: "memory", action: "add", content: "Uses npm scripts" });

    const block = store.buildInjection(root, cfg);
    assert.ok(block.includes(store.MARKER));
    assert.ok(block.includes(store.MEMORY_MARKER));
    assert.ok(block.includes("Likes dark themes"));
    assert.ok(block.includes("Uses npm scripts"));
    assert.equal(store.alreadyInjected(block), true);

    store.bumpToolCount(root, cfg, "memory");
    assert.equal(store.loadNudgeState(root).toolCount, 0);
    store.bumpToolCount(root, cfg, "read_file");
    assert.equal(store.loadNudgeState(root).pending, false);
    store.bumpToolCount(root, cfg, "read_file");
    assert.equal(store.loadNudgeState(root).pending, true);
    assert.equal(store.consumeNudge(root, cfg), store.NUDGE_LINE);
    assert.equal(store.loadNudgeState(root).pending, false);
  });
});

describe("cn.star.user-profile prompt-compose & lifecycle", () => {
  it("composes unique fragments from prompt.d", () => {
    const home = makeTempDir("up-home-");
    compose.writeFragment("a-plugin", "Alpha rule: stay sharp.", home);
    compose.writeFragment("b-plugin", "Beta rule: run tests.", home);
    assert.deepEqual(compose.listIds(home).sort(), ["a-plugin.md", "b-plugin.md"]);

    const composed = compose.compose("Base system prompt", home);
    assert.ok(composed.includes("Alpha rule: stay sharp."));
    assert.ok(composed.includes("Beta rule: run tests."));

    // Already-present fragments are not duplicated.
    const twice = compose.compose(composed, home);
    assert.equal(twice, composed.trim());
  });

  it("loads, registers command, reacts to settingsChanged, and unloads cleanly", async () => {
    const home = makeTempDir("up-lifecycle-");
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevPi = globalThis.pi;

    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const commands = new Map();
    const handlers = new Map();
    const toasts = [];
    let settings = { enabled: true, userCharLimit: 1500 };

    globalThis.pi = {
      plugin: { getSettings: async () => settings },
      commands: {
        register: async (cmd) => commands.set(cmd.id, cmd),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        showToast: async (msg) => toasts.push(msg),
      },
      events: {
        on: (ev, fn) => handlers.set(ev, fn),
      },
    };

    try {
      await plugin.onLoad();
      assert.ok(commands.has("user-profile.status"));
      await commands.get("user-profile.status").run();
      assert.equal(toasts.length, 1);
      assert.match(toasts[0], /user 0%.*on/);

      settings = { enabled: false, userCharLimit: 1200 };
      handlers.get("plugin:settingsChanged")();
      await new Promise((r) => setTimeout(r, 20));
      const saved = store.loadConfig(store.defaultRoot());
      assert.equal(saved.enabled, false);
      assert.equal(saved.userCharLimit, 1200);
    } finally {
      await plugin.onUnload();
      assert.equal(commands.has("user-profile.status"), false);
      process.env.HOME = prevHome;
      process.env.USERPROFILE = prevUserProfile;
      globalThis.pi = prevPi;
    }
  });
});
