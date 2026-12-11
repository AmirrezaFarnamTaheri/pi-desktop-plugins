"use strict";

/**
 * The panel payload cache, pinned against out-of-order scans.
 *
 * `graphData` starts the git read, builds the graph synchronously, and only then
 * awaits git — so two overlapping calls can finish in an order neither of them
 * started in. The cache has to keep the entry of the scan that started later: an
 * older scan writing its own graph last served a stale file list and a stale
 * working tree for up to `CACHE_MS`.
 *
 * Both knobs the race needs are controlled here instead of waited for: the fake
 * clock moves past the git cache window without sleeping, and the async `git`
 * spawn of the first scan is parked until the second scan is done. A wall-clock
 * version of this test would fail a correct cache under load.
 *
 * The child_process patch is installed before `main.js` is required, because
 * `shared/git.cjs` destructures the spawn functions when it loads.
 */

const child = require("node:child_process");
const realExecFile = child.execFile;

/** Git spawns parked by the test, released by hand. */
let parked = [];
let holdGit = false;

child.execFile = function controlledExecFile(file, args, options, callback) {
  if (file !== "git") return realExecFile.apply(this, arguments);
  const spawn = () => realExecFile.call(child, file, args, options, callback);
  if (holdGit) {
    parked.push(spawn);
    return undefined;
  }
  return spawn();
};

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main");
const { graphData } = plugin.__internals;

/** Let every already-queued microtask (and the setImmediate phase) run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("an older scan that finishes last does not overwrite the newer cache entry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-cache-"));
  const realNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    await plugin.onUnload();
    fs.writeFileSync(path.join(root, "old.js"), "export const old = 1;\n", "utf8");

    // The first scan starts at t=1000, sees only `old.js`, and parks in `await git`.
    holdGit = true;
    const first = graphData({ root });
    await tick();
    assert.ok(parked.length >= 1, "the first scan is inside its git read");

    // The second scan starts 1.6 s later — past the git cache window, so it reads
    // git itself — and the folder now holds `new.js` too. It finishes first.
    fs.writeFileSync(path.join(root, "new.js"), "export const fresh = 2;\n", "utf8");
    holdGit = false;
    now = 2_600;
    const second = graphData({ root });
    const secondData = await second;
    assert.equal(secondData.stats.files, 2, "the newer scan sees both files");
    assert.equal(secondData.scannedAt, 2_600);

    // Release the first scan: it now finishes last, carrying the older graph.
    const waiting = parked;
    parked = [];
    for (const spawn of waiting) spawn();
    const firstData = await first;
    assert.equal(firstData.stats.files, 1, "the first scan kept its own older reading");
    assert.equal(firstData.scannedAt, 1_000);

    // Inside the cache window the panel must be served the newer entry, not the
    // one that merely finished last.
    now = 2_700;
    const served = await graphData({ root });
    assert.equal(served, secondData, "the newer entry survived the older write");
    assert.equal(served.scannedAt, 2_600, "and it is the one that started later");
    assert.equal(served.stats.files, 2);
  } finally {
    holdGit = false;
    parked = [];
    Date.now = realNow;
    await plugin.onUnload();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a later scan still replaces the entry once it is genuinely newer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-cache-"));
  const realNow = Date.now;
  let now = 5_000;
  Date.now = () => now;
  try {
    await plugin.onUnload();
    fs.writeFileSync(path.join(root, "a.js"), "export const a = 1;\n", "utf8");
    const first = await graphData({ root });
    assert.equal(first.stats.files, 1);

    fs.writeFileSync(path.join(root, "b.js"), "export const b = 2;\n", "utf8");
    now = 5_000 + 4_000; // past CACHE_MS: the entry is expired, not merely older
    const second = await graphData({ root });
    assert.equal(second.scannedAt, 9_000);
    assert.equal(second.stats.files, 2, "the newer scan is cached, not discarded by the guard");

    // And it is the one served afterwards.
    now = 9_500;
    const served = await graphData({ root });
    assert.equal(served, second);
    assert.equal(served.stats.files, 2);
  } finally {
    Date.now = realNow;
    await plugin.onUnload();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
