"use strict";

/**
 * The provider lock.
 *
 * Two defects of the same family live here — a writer must never be dispossessed
 * of a lock it still owns:
 *
 *   - a writer paused longer than ten minutes inside the critical section had its
 *     lock declared abandoned because of its age (a pid alone could not be dated
 *     against the clock); a second writer then entered, and the first went on to
 *     overwrite the pool *and* delete the replacement lock;
 *   - two processes could both decide that the same lock was abandoned; one
 *     reclaimed it and acquired a fresh lock, and the other then deleted that new
 *     lock — an identity check before `unlink` is not enough, because the path can
 *     be replaced between the check and the delete.
 *
 * Nothing here sleeps: the clock is injected, and the reclamation protocol is
 * driven directly so both races are deterministic in one process.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const storage = require("../lib/storage");
const locks = require("../lib/owner-lock.cjs");

/** A pid nothing is running under, so a lock naming it is abandoned by definition. */
const DEAD_PID = 999999;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "keypool-lock-"));
}

function poolValue(providerId) {
  return { version: 1, providerId, keys: [{ id: "k1", secret: "sk-fixture-lock-1" }] };
}

/** Leftover private claim paths must never survive a lock operation. */
function strays(dir) {
  return fs.readdirSync(dir).filter((name) => /\.(?:reclaim|release)$/.test(name));
}

test("a writer paused for hours keeps its lock; only an exited owner loses one", () => {
  const dir = tempDir();
  try {
    const owner = storage.createStore(dir);
    const file = owner.file("anthropic");
    const lock = `${file}.lock`;
    owner.write("anthropic", poolValue("anthropic"));

    // The waiting writer's clock is five hours past a six-hour-old pause: under the
    // old ten-minute age bound that was more than enough to declare the lock
    // abandoned and walk straight into the critical section.
    const pausedAt = new Date(Date.now() - 6 * 60 * 60_000);
    const rival = storage.createStore(dir, { now: pausedAt.getTime() + 5 * 60 * 60_000 });

    let rivalEntered = false;
    let refusal = null;
    owner.withLock("anthropic", () => {
      // The writer is inside the critical section and has been for a long time. It
      // is still alive, which is the only thing that decides ownership.
      fs.utimesSync(lock, pausedAt, pausedAt);
      const before = fs.readFileSync(lock, "utf8");
      try {
        rival.withLock("anthropic", () => {
          rivalEntered = true;
        });
      } catch (error) {
        refusal = error;
      }
      assert.ok(fs.existsSync(lock), "the live writer's lock must not be removed");
      assert.equal(fs.readFileSync(lock, "utf8"), before, "and it is still the same lock record");
    });

    assert.equal(rivalEntered, false, "a second writer must not enter while the first is alive");
    assert.match(messageOf(refusal), /Store locked by another writer/);
    assert.deepEqual(strays(dir), [], "no private claim path is left behind");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock left by a writer that died is reclaimed even with a live-looking pid range", () => {
  const dir = tempDir();
  try {
    const reports = [];
    const store = storage.createStore(dir, { onReport: (report) => reports.push(report) });
    const file = store.file("zai");
    const lock = `${file}.lock`;
    store.write("zai", poolValue("zai"));

    fs.writeFileSync(lock, JSON.stringify({ version: 1, token: "dead-writer-token", pid: DEAD_PID }), "utf8");
    assert.deepEqual(store.read("zai"), poolValue("zai"), "the pool is readable again");
    assert.equal(fs.existsSync(lock), false, "the abandoned lock is gone");
    assert.ok(
      reports.some((report) => report.source === "lock" && new RegExp(`pid ${DEAD_PID}`).test(report.reason)),
      "and the reclaim is reported, not silent",
    );
    assert.deepEqual(strays(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock whose record names no owner is refused, not guessed at", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("mistral");
    const lock = `${file}.lock`;
    store.write("mistral", poolValue("mistral"));

    // An unreadable record is not evidence that the writer is gone, so the writer
    // that owns it keeps it and the caller gets the manual-recovery message.
    fs.writeFileSync(lock, "not-a-pid", "utf8");
    assert.throws(() => store.read("mistral"), /Store locked by another writer/);
    assert.ok(fs.existsSync(lock), "the unverifiable lock is left for the operator");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reclaimer that loses the race cannot delete the lock that replaced the stale one", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("openai");
    const lock = `${file}.lock`;
    store.write("openai", poolValue("openai"));

    // What a crashed writer left behind.
    fs.writeFileSync(lock, String(DEAD_PID), "utf8");

    // Both writers decide this lock is abandoned. A wins the claim.
    const observed = locks.observeLock(lock);
    assert.ok(observed, "the abandoned lock was seen");
    const first = locks.claimAbandonedLock(lock, observed, `pid ${DEAD_PID} is not running`);
    assert.equal(first.removed, true, "exactly one reclaimer wins the stale lock");

    let holderToken = null;
    const outcome = store.withLock("openai", () => {
      // A now owns a fresh lock of its own.
      holderToken = locks.observeLock(lock).token;
      assert.ok(holderToken, "the winning writer wrote a fresh lock record");

      // B still holds the observation it made of the *stale* lock and acts on it.
      // Before the protocol was ownership-aware this `unlink` deleted A's lock, and
      // a third writer walked in.
      const second = locks.claimAbandonedLock(lock, observed, `pid ${DEAD_PID} is not running`);
      assert.equal(second.removed, false, "the loser must not report the lock as removed");
      assert.equal(second.restored, true, "it puts back the lock it moved by mistake");

      const after = locks.observeLock(lock);
      assert.ok(after, "the replacement lock must still exist");
      assert.equal(after.token, holderToken, "and it is still the winner's lock");
      return "held";
    });

    assert.equal(outcome, "held");
    assert.deepEqual(strays(dir), [], "claim paths are cleaned up");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a release never deletes a lock it does not own", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("groq");
    const lock = `${file}.lock`;
    store.write("groq", poolValue("groq"));

    // While the writer was inside its section the record was replaced (a reclaimer
    // that ignored the ownership rules, or a hostile actor).
    const foreign = JSON.stringify({ version: 1, token: "someone-else", pid: process.pid });
    fs.writeFileSync(lock, foreign, "utf8");

    assert.equal(locks.releaseLock(lock, "our-own-token"), "replaced");
    assert.ok(fs.existsSync(lock), "the foreign lock survives the release");
    assert.equal(locks.observeLock(lock).token, "someone-else");
    assert.deepEqual(strays(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock record carries an owner identity, not just a pid", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("deepseek");
    const lock = `${file}.lock`;
    store.write("deepseek", poolValue("deepseek"));

    store.withLock("deepseek", () => {
      const raw = fs.readFileSync(lock, "utf8");
      const record = JSON.parse(raw);
      assert.equal(record.version, 1);
      assert.match(record.token, /^[0-9a-f-]{36}$/, "each acquisition gets a fresh, unique token");
      assert.equal(record.pid, process.pid, "the pid stays for the operator's benefit");
      assert.equal(record.host, os.hostname(), "and the host, so a shared store is not judged blind");
    });
    assert.equal(fs.existsSync(lock), false, "and the lock is gone after the section");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The refusal message, or null when the second writer unexpectedly got in. */
function messageOf(error) {
  return error && error.message;
}
