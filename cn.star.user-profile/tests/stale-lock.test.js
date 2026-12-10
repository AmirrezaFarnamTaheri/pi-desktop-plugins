"use strict";

// A crashed writer used to disable this store forever: the lock was never
// reclaimed, so every later write was refused with "retry later", which never
// helped. The store now reclaims a lock whose owner is provably gone, and still
// refuses one whose owner is alive.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const store = require("../src/memory-store.js");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function plantLock(root, target, pid) {
  const lock = `${store.fileFor(root, target)}.lock`;
  fs.writeFileSync(
    lock,
    JSON.stringify({ v: 1, token: `t-${pid}`, pid, host: os.hostname() }),
    "utf8",
  );
  return lock;
}

describe("a stale lock does not block the store forever", () => {
  it("reclaims a lock whose owning process is gone, and commits the write", () => {
    const root = makeTempDir("profile-stale-lock-");
    const cfg = store.saveConfig(root, {});
    // 999999 is not a live pid on any supported host.
    const lock = plantLock(root, "memory", 999999);

    const result = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "Recovered after a crashed writer",
    });

    assert.equal(result.success, true, `expected the write to succeed, got ${result.error}`);
    assert.equal(fs.existsSync(lock), false, "the abandoned lock should be gone");
    const doc = fs.readFileSync(store.fileFor(root, "memory"), "utf8");
    assert.match(doc, /Recovered after a crashed writer/);
  });

  it("still refuses a lock held by a live process, and leaves it untouched", () => {
    const root = makeTempDir("profile-live-lock-");
    const cfg = store.saveConfig(root, {});
    const lock = plantLock(root, "memory", process.pid);
    const before = fs.readFileSync(lock, "utf8");

    const result = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "Must not be written",
    });

    assert.equal(result.success, false);
    assert.match(result.error, /locked/i);
    assert.equal(fs.readFileSync(lock, "utf8"), before, "a live writer's lock must not be touched");
  });

  it("reclaims an unreadable lock once it is old enough to be a crash", () => {
    const root = makeTempDir("profile-empty-lock-");
    const cfg = store.saveConfig(root, {});
    const lock = `${store.fileFor(root, "memory")}.lock`;
    fs.writeFileSync(lock, "", "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);

    const result = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "Recovered from an empty lock file",
    });

    assert.equal(result.success, true, `expected the write to succeed, got ${result.error}`);
    assert.equal(fs.existsSync(lock), false);
  });

  it("does not reclaim an empty lock that was created a moment ago", () => {
    const root = makeTempDir("profile-fresh-empty-lock-");
    const cfg = store.saveConfig(root, {});
    const lock = `${store.fileFor(root, "memory")}.lock`;
    fs.writeFileSync(lock, "", "utf8");

    const result = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "Racy writer still in flight",
    });

    assert.equal(result.success, false, "a lock being written right now must not be stolen");
    assert.match(result.error, /locked/i);
  });
});
