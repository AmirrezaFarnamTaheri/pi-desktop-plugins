"use strict";

/**
 * Races and judgement calls in the pool store.
 *
 *   - **Corrupt-file quarantine.** The target name was picked by asking whether it
 *     existed and then renaming onto it, so two corruptions reported in the same
 *     millisecond could pick the same name and the second would overwrite the first
 *     — the only bytes of a save that did not parse. Claiming the name instead
 *     (`open … wx`) makes the choice exclusive.
 *   - **Restoring from `.bak`.** The primary was checked with `existsSync` and then
 *     written, which is a window: a writer that created the file in between had its
 *     save replaced by an older one. The claim is what closes it.
 *   - **A lock record that names no host.** A pid-only record is what an older build
 *     left behind, and a pid number is not proof of anything on a machine that
 *     reuses numbers — and no proof at all of a host on a shared data directory. It
 *     is left for the operator, who can see the machine.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const storage = require("../lib/storage");

const DEAD_PID = 999999;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "keypool-race-"));
}

function poolValue(providerId, secret) {
  return { version: 1, providerId, keys: [{ id: "k1", secret }] };
}

test("a quarantine name is claimed, so two corruptions in one millisecond cannot overwrite each other", () => {
  const dir = tempDir();
  try {
    const file = storage.poolFile(dir, "openai");
    const stamp = new Date("2024-05-01T12:00:00.000Z");
    const first = storage.quarantinePathFor(file, stamp);
    // No file was written between the two calls: the name itself must be taken.
    const second = storage.quarantinePathFor(file, stamp);
    assert.notEqual(first, second, "the second call must not choose a name the first already owns");
    assert.ok(fs.existsSync(first) && fs.existsSync(second), "each name is claimed on disk");
    // A real quarantine still lands on the claimed path, and only there.
    const corrupt = storage.poolFile(dir, "anthropic");
    fs.writeFileSync(corrupt, "{ not json", "utf8");
    const report = storage.readJsonReported(corrupt);
    assert.match(path.basename(report.quarantined), /^anthropic\.json\.corrupt-/);
    assert.equal(fs.readFileSync(report.quarantined, "utf8"), "{ not json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a restore never clobbers a primary that appeared after the check", () => {
  const dir = tempDir();
  try {
    const durable = require("../lib/durable-file.cjs");
    const file = storage.poolFile(dir, "openai");
    const fromBackup = poolValue("openai", "sk-fixture-backup-1");
    const concurrent = {
      version: 1,
      providerId: "openai",
      keys: [
        { id: "k1", secret: "sk-fixture-concurrent-1" },
        { id: "k2", secret: "sk-fixture-concurrent-2" },
      ],
    };
    fs.writeFileSync(`${file}.bak`, JSON.stringify(fromBackup), { mode: storage.FILE_MODE });

    // The reader saw no primary. Between that read and the restore, another writer
    // created one — and the reader's existence check is stale, which is exactly the
    // window: the old code then renamed the older backup over the newer save.
    const realReadText = durable.readText;
    const realExists = fs.existsSync;
    durable.readText = (target, maxBytes) => {
      if (target === `${file}.bak` && !realExists(file)) {
        fs.writeFileSync(file, JSON.stringify(concurrent), { mode: storage.FILE_MODE });
      }
      return realReadText(target, maxBytes);
    };
    fs.existsSync = (target) => (target === file ? false : realExists(target));
    let report;
    try {
      report = storage.readJsonReported(file);
    } finally {
      durable.readText = realReadText;
      fs.existsSync = realExists;
    }

    assert.equal(report.source, "backup", "the caller still gets the recovered document");
    assert.equal(report.value.keys.length, 1);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(file, "utf8")),
      concurrent,
      "the primary another writer just created is left alone",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test("a lock record that names no host is left for the operator", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("mistral");
    const lock = `${file}.lock`;
    store.write("mistral", poolValue("mistral", "sk-fixture-mistral-1"));

    // What an older build wrote: a pid and nothing else.
    fs.writeFileSync(lock, String(DEAD_PID), "utf8");
    assert.throws(() => store.read("mistral"), /Store locked by another writer/);
    assert.ok(fs.existsSync(lock), "a record that names no owner survives a read");

    // A record written by this build names its host, so a dead owner is provable.
    fs.writeFileSync(
      lock,
      JSON.stringify({ version: 1, token: "dead-writer", pid: DEAD_PID, host: os.hostname() }),
      "utf8",
    );
    assert.equal(store.read("mistral").keys.length, 1, "the pool is readable again");
    assert.equal(fs.existsSync(lock), false, "and the abandoned lock is gone");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock naming another host is never reclaimed", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("groq");
    const lock = `${file}.lock`;
    store.write("groq", poolValue("groq", "sk-fixture-groq-1"));
    fs.writeFileSync(
      lock,
      JSON.stringify({ version: 1, token: "elsewhere", pid: DEAD_PID, host: "another-machine" }),
      "utf8",
    );
    assert.throws(() => store.read("groq"), /Store locked by another writer/);
    assert.ok(fs.existsSync(lock));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
