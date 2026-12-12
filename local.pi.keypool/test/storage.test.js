"use strict";

/**
 * Persistence checks: quarantine-and-recover, and the retrying atomic replace.
 *
 * Everything here runs against a throwaway directory. The Windows rename failure
 * is simulated by replacing `fs.renameSync` for the duration of one test, which
 * is the only way to exercise EPERM/EBUSY deterministically on a machine that
 * happens to have an idle disk.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const storage = require("../lib/storage");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "keypool-storage-"));
}

function names(dir) {
  return fs.readdirSync(dir).sort();
}

function corruptFile(file, text) {
  fs.writeFileSync(file, text, "utf8");
}

const CORRUPT = '{ "version": 1, "keys": [ { "id": "k1"';

/* ------------------------------------------------------- quarantine and recover */

test("a corrupt pool file is quarantined with a timestamp and recovered from .bak", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "openai");
  const previous = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "sk-old" }] };
  const newer = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "sk-new" }] };

  // Two saves: the second leaves the first in `openai.json.bak`.
  storage.writeJsonAtomic(file, previous);
  const second = storage.writeJsonAtomic(file, newer);
  assert.equal(second.retries, 0, "an uncontended rename needs no retry");
  assert.equal(second.backedUp, true, "the replaced file was copied to .bak");
  assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")), previous);

  corruptFile(file, CORRUPT);

  const report = storage.readJsonReported(file);
  assert.equal(report.source, "backup", "the reader falls back to .bak instead of throwing");
  assert.deepEqual(report.value, previous, "the recovered document is the previous save");
  assert.ok(report.reason && report.reason.length > 0, "the parse failure is reported, not swallowed");

  // The bad copy is moved aside, never deleted, and its name carries a timestamp.
  const quarantined = path.basename(report.quarantined);
  assert.match(quarantined, /^openai\.json\.corrupt-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  assert.equal(fs.readFileSync(report.quarantined, "utf8"), CORRUPT, "the bad bytes are kept for inspection");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), previous, "the recovered document replaces the quarantined primary");
  assert.ok(fs.existsSync(`${file}.bak`), "the backup survives the recovery");
  assert.ok(storage.getStats().recoveries >= 1, "the recovery is counted");
});

test("with no .bak a corrupt file is quarantined and the reader starts empty, saying so", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "groq");
  corruptFile(file, CORRUPT);

  const report = storage.readJsonReported(file);
  assert.equal(report.source, "empty");
  assert.equal(report.value, null, "an empty document, not an exception");
  assert.match(report.reason, /JSON/);
  assert.match(path.basename(report.quarantined), /^groq\.json\.corrupt-/);
  assert.ok(fs.existsSync(report.quarantined));

  // Through the store, the same read yields "no pool yet" rather than dying.
  const store = storage.createStore(dir);
  assert.equal(store.read("groq"), null);
});

test("the store reports which recovery path it took, and stays quiet on a clean read", () => {
  const dir = tempDir();
  const reports = [];
  const store = storage.createStore(dir, { onReport: (report) => reports.push(report) });

  store.write("openai", { version: 1, providerId: "openai", keys: [] });
  assert.deepEqual(store.read("openai"), { version: 1, providerId: "openai", keys: [] });
  assert.equal(reports.length, 0, "a readable file is not an incident");

  corruptFile(store.file("openai"), CORRUPT);
  assert.equal(store.read("openai"), null);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].source, "empty");
  assert.match(reports[0].reason, /JSON/, "the parse message travels with the report");
});

test("a quarantine never overwrites an earlier one", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "xai");
  const stamp = new Date("2024-05-01T12:00:00.000Z");
  const first = storage.quarantinePathFor(file, stamp);
  fs.writeFileSync(first, "{}", "utf8");
  const second = storage.quarantinePathFor(file, stamp);
  assert.notEqual(first, second);
  assert.ok(second.startsWith(first));
  assert.match(second, /-2$/);
});
test("recovering from a backup reports the save it could not carry over", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "deepseek");
  const older = { version: 1, providerId: "deepseek", keys: [{ id: "k1", secret: "sk-old-1" }] };
  const newer = { version: 1, providerId: "deepseek", keys: [{ id: "k1", secret: "sk-old-1" }, { id: "k2", secret: "sk-new-2" }] };
  // Two saves; the second leaves the first in `.bak`. The next save happens, then the
  // primary is corrupted — so `.bak` is one save behind the file it replaced.
  storage.writeJsonAtomic(file, older);
  storage.writeJsonAtomic(file, newer);
  const latest = { version: 1, providerId: "deepseek", keys: [...newer.keys, { id: "k3", secret: "sk-new-3" }] };
  fs.writeFileSync(file, JSON.stringify(latest), "utf8");
  fs.writeFileSync(`${file}.bak`, JSON.stringify(newer), "utf8");
  corruptFile(file, CORRUPT);

  const report = storage.readJsonReported(file);
  assert.equal(report.source, "backup");
  assert.equal(report.value.keys.length, 2, "the backup holds the save before the newest one");
  // The newest save is not in the recovered document. It is not silent either: the
  // result names the quarantined file that still holds it.
  assert.equal(report.droppedSave, report.quarantined);
  assert.match(path.basename(report.droppedSave), /^deepseek\.json\.corrupt-/);
  assert.equal(fs.readFileSync(report.droppedSave, "utf8"), CORRUPT, "and that file really holds the bytes");
});

test("a lock left by a writer that died is cleared instead of disabling the pool", () => {
  const dir = tempDir();
  const reports = [];
  const store = storage.createStore(dir, { onReport: (report) => reports.push(report) });
  const file = store.file("anthropic");
  fs.writeFileSync(file, JSON.stringify({ version: 1, providerId: "anthropic", keys: [{ id: "k1", secret: "sk-live-1" }] }));

  // A record that names this host and a pid that is not running is provably
  // abandoned: before this, the pool was locked forever and every request for the
  // provider was rejected.
  fs.writeFileSync(
    `${file}.lock`,
    JSON.stringify({ v: 1, token: "t-dead", pid: 999999, host: require("node:os").hostname() }),
    "utf8",
  );
  const read = store.read("anthropic");
  assert.equal(read.keys.length, 1, "the pool is readable again");
  assert.equal(fs.existsSync(`${file}.lock`), false, "and the abandoned lock is gone");
  assert.ok(
    reports.some((report) => report.source === "lock" && /999999/.test(report.reason)),
    "the removal is reported, not silent",
  );

  // A bare pid with no token and no host is a legacy record from a store that may
  // be shared or roaming: the same pid can be free here and live on the other
  // machine, so it is left for the operator instead of guessed at.
  fs.writeFileSync(`${file}.lock`, "999999", "utf8");
  assert.throws(() => store.read("anthropic"), /Store locked by another writer/);
  assert.equal(fs.existsSync(`${file}.lock`), true, "an unjudgeable record is left alone");
  fs.rmSync(`${file}.lock`, { force: true });

  // A lock held by a live process is still an error, however long it has been held:
  // age is not evidence that a writer stopped (test/lock.test.js drives the
  // paused-writer case with an injected clock).
  fs.writeFileSync(`${file}.lock`, String(process.pid), "utf8");
  assert.throws(() => store.read("anthropic"), /Store locked by another writer/);
  assert.ok(fs.existsSync(`${file}.lock`), "a live lock is left alone");
});

/* ------------------------------------------------------------ retrying replace */

test("a rename that fails once and then succeeds returns success and counts the retry", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "mistral");
  const original = fs.renameSync;
  let attempts = 0;

  storage.resetStats();
  fs.renameSync = (from, to) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("EBUSY: resource busy or locked, rename");
      error.code = "EBUSY";
      throw error;
    }
    return original(from, to);
  };
  let result;
  try {
    result = storage.writeJsonAtomic(file, { version: 1, providerId: "mistral", keys: [{ id: "k1" }] });
  } finally {
    fs.renameSync = original;
  }

  assert.equal(attempts, 2, "the rename was attempted twice");
  assert.equal(result.retries, 1, "the retry count is reported to the caller");
  assert.equal(storage.getStats().renameRetries, 1, "and accumulated where a log can see it");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    version: 1,
    providerId: "mistral",
    keys: [{ id: "k1" }],
  });
  assert.deepEqual(
    names(dir).filter((name) => name.endsWith(".tmp")),
    [],
    "no temp file survives a write that eventually worked",
  );
});

test("exhausting the retries surfaces the original error and leaves no temp file", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "deepseek");
  storage.writeJsonAtomic(file, { version: 1, providerId: "deepseek", keys: [] });
  const before = fs.readFileSync(file, "utf8");

  const original = fs.renameSync;
  let attempts = 0;
  const failure = new Error("EBUSY: resource busy or locked, rename");
  failure.code = "EBUSY";
  fs.renameSync = () => {
    attempts += 1;
    throw failure;
  };
  storage.resetStats();
  try {
    assert.throws(
      () => storage.writeJsonAtomic(file, { version: 1, providerId: "deepseek", keys: [{ id: "k9" }] }),
      (error) => {
        // The error the filesystem produced, not a wrapper: the operator has to be
        // able to read the real reason out of the log.
        assert.equal(error, failure);
        assert.equal(error.code, "EBUSY");
        return true;
      },
    );
  } finally {
    fs.renameSync = original;
  }

  assert.equal(attempts, storage.RENAME_RETRY_ATTEMPTS, "it tried exactly the declared number of times");
  assert.equal(storage.getStats().renameRetries, storage.RENAME_RETRY_ATTEMPTS - 1);
  assert.equal(storage.getStats().renameFailures, 1);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the pool file is untouched by a failed replace");
  assert.deepEqual(
    names(dir).filter((name) => name.endsWith(".tmp")),
    [],
    "the temp file is removed when the replace gives up",
  );
});

test("a non-retryable rename error fails immediately", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "nvidia");
  const original = fs.renameSync;
  let attempts = 0;
  const failure = new Error("ENOSPC: no space left on device, rename");
  failure.code = "ENOSPC";
  fs.renameSync = () => {
    attempts += 1;
    throw failure;
  };
  try {
    assert.throws(() => storage.writeJsonAtomic(file, { version: 1 }), (error) => error === failure);
  } finally {
    fs.renameSync = original;
  }
  assert.equal(attempts, 1, "a full disk is not something waiting 50 ms will fix");
});

/* -------------------------------------------------------------------- durability */

test("a save keeps exactly one .bak and fsyncs without holding a handle open", () => {
  const dir = tempDir();
  const file = storage.poolFile(dir, "openrouter");

  storage.writeJsonAtomic(file, { generation: 1 });
  assert.ok(!fs.existsSync(`${file}.bak`), "the very first save replaces nothing");

  storage.writeJsonAtomic(file, { generation: 2 });
  storage.writeJsonAtomic(file, { generation: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { generation: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")), { generation: 2 }, "one .bak, the previous save");
  assert.deepEqual(
    names(dir).filter((name) => /\.tmp$/.test(name)),
    [],
    "nothing is left open or lying around",
  );
});

test("the store removes the pool file and its backup together", () => {
  const dir = tempDir();
  const store = storage.createStore(dir);
  store.write("openai", { version: 1, keys: [] });
  store.write("openai", { version: 1, keys: [] });
  assert.ok(fs.existsSync(`${store.file("openai")}.bak`));
  store.remove("openai");
  assert.ok(!fs.existsSync(store.file("openai")));
  assert.ok(!fs.existsSync(`${store.file("openai")}.bak`));
  assert.deepEqual(store.listFiles(), []);
});

test("a recovered pool stays active across repeated store reads and enumeration", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const previous = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "test-key" }] };
    store.write("openai", previous);
    store.write("openai", { ...previous, keys: [] });
    corruptFile(store.file("openai"), CORRUPT);

    assert.deepEqual(store.read("openai"), previous);
    assert.deepEqual(store.read("openai"), previous);
    assert.deepEqual(store.listFiles(), ["openai"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(storage.backupPathFor(store.file("openai")), "utf8")), previous);
    store.remove("openai");
    assert.equal(store.read("openai"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a valid backup is recovered even when the primary is already missing", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const previous = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "test-key" }] };
    fs.writeFileSync(storage.backupPathFor(store.file("openai")), JSON.stringify(previous), { mode: storage.FILE_MODE });
    assert.deepEqual(store.read("openai"), previous);
    assert.deepEqual(store.read("openai"), previous);
    assert.deepEqual(store.listFiles(), ["openai"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses a syntactically valid but structurally invalid pool backup", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("openai");
    fs.writeFileSync(storage.backupPathFor(file), JSON.stringify({ version: 1, keys: "not-an-array" }));
    assert.equal(store.read("openai"), null);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("oversized pool reads are rejected before the first descriptor data read", () => {
  const dir = tempDir();
  const original = fs.readSync;
  let reads = 0;
  try {
    const file = storage.poolFile(dir, "openai");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, storage.MAX_FILE_BYTES + 1);
    fs.readSync = function (...args) { reads++; return original.apply(this, args); };
    assert.throws(() => storage.readJsonReported(file), /larger than/);
    assert.equal(reads, 0, "size guard must precede all data reads");
  } finally { fs.readSync = original; fs.rmSync(dir, { recursive: true, force: true }); }
});

test("lists a recoverable provider whose primary is missing", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    fs.writeFileSync(storage.backupPathFor(store.file("openai")), JSON.stringify({ version: 1, providerId: "openai", keys: [] }));
    assert.deepEqual(store.listFiles(), ["openai"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("never replaces a valid backup with invalid primary bytes on save", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const valid = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "fixture" }] };
    store.write("openai", valid);
    store.write("openai", { ...valid, keys: [] });
    fs.writeFileSync(store.file("openai"), "{ invalid");
    store.write("openai", { ...valid, keys: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(storage.backupPathFor(store.file("openai")), "utf8")), valid);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("provider mutation lock rejects overlapping writers and releases after failure", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    assert.throws(() => store.withLock("openai", () => store.withLock("openai", () => {})), /lock|exist|busy/i);
    assert.throws(() => store.withLock("openai", () => { throw new Error("mutation failed"); }), /mutation failed/);
    assert.equal(store.withLock("openai", () => 42), 42);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("recovery, direct writes and removal cannot race with a cooperating writer", () => {
  const dir = tempDir();
  try {
    const owner = storage.createStore(dir);
    const rival = storage.createStore(dir);
    const value = { version: 1, providerId: "openai", keys: [] };
    owner.write("openai", value);
    owner.write("openai", value);
    fs.writeFileSync(owner.file("openai"), "{ damaged");
    owner.withLock("openai", () => {
      assert.throws(() => rival.read("openai"), /locked/i);
      assert.throws(() => rival.write("openai", value), /locked/i);
      assert.throws(() => rival.remove("openai"), /locked/i);
      assert.equal(fs.readFileSync(owner.file("openai"), "utf8"), "{ damaged");
      assert.deepEqual(owner.read("openai"), value);
      owner.write("openai", value);
    });
    assert.deepEqual(rival.read("openai"), value);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("multi-provider transaction releases every lock when one provider is busy", () => {
  const dir = tempDir();
  try {
    const owner = storage.createStore(dir);
    const rival = storage.createStore(dir);
    owner.withLock("zai", () => {
      assert.throws(() => rival.withLocks(["zai", "openai"], () => assert.fail("busy transaction ran")), /locked/i);
      assert.equal(rival.withLock("openai", () => 42), 42);
    });
    assert.equal(rival.withLocks(["zai", "openai", "zai"], () => 17), 17);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("malformed UTF-8 is quarantined and recovered from a validated backup", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("openai");
    const previous = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "fixture-key", enabled: false }] };
    store.write("openai", previous);
    store.write("openai", { ...previous, keys: [] });
    fs.writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
    const recovered = store.readReported("openai");
    assert.equal(recovered.source, "backup");
    assert.deepEqual(recovered.value, previous);
    assert.ok(recovered.quarantined);
    assert.deepEqual(fs.readFileSync(recovered.quarantined), Buffer.from([0x7b, 0xff, 0x7d]));
    assert.deepEqual(store.read("openai"), previous);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("invalid persisted enabled fields cannot become eligible credentials", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const disabled = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "fixture-key", enabled: false }] };
    store.write("openai", disabled);
    store.write("openai", disabled);
    const invalid = { ...disabled, keys: [{ ...disabled.keys[0], enabled: "false" }] };
    assert.throws(() => store.write("openai", invalid), /schema/i);
    fs.writeFileSync(store.file("openai"), JSON.stringify(invalid));
    assert.deepEqual(store.read("openai"), disabled);
    const legacy = { ...disabled, keys: [{ id: "k1", secret: "fixture-key" }] };
    store.write("openai", legacy);
    assert.deepEqual(store.read("openai"), legacy);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test("configuration JSON files cannot be opened or enumerated as provider pools", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    fs.writeFileSync(path.join(dir, "providers.json"), JSON.stringify([{ id: "fixture" }]), "utf8");
    fs.writeFileSync(path.join(dir, "model-overrides.json"), JSON.stringify({ version: 1, providers: {} }), "utf8");
    store.write("openai", { version: 1, providerId: "openai", keys: [] });

    assert.throws(() => store.file("providers"), /Invalid pool provider id/);
    assert.throws(() => store.read("model-overrides"), /Invalid pool provider id/);
    assert.deepEqual(store.listFiles(), ["openai"]);
    assert.equal(store.withLock("providers", () => "locked"), "locked", "configuration lock IDs remain usable");
    assert.equal(fs.existsSync(path.join(dir, "providers.json")), true, "the provider catalogue was not quarantined");
    assert.equal(fs.existsSync(path.join(dir, "model-overrides.json")), true, "the model selections were not quarantined");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("removeEmpty refuses corrupt and quarantined pools even after a recovery read", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("openai");
    const empty = { version: 1, providerId: "openai", keys: [] };
    store.write("openai", empty);
    store.write("openai", empty);
    corruptFile(file, CORRUPT);
    assert.throws(() => store.removeEmpty("openai"), /could not be read/i);
    assert.equal(fs.readFileSync(file, "utf8"), CORRUPT);
    assert.deepEqual(store.read("openai"), empty);
    const before = names(dir);
    assert.throws(() => store.removeEmpty("openai"), /quarantined/i);
    assert.deepEqual(names(dir), before);
    assert.deepEqual(store.read("openai"), empty);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("removeEmpty checks a backup when the primary is absent and permits intentional key removal", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    const file = store.file("openai");
    const full = { version: 1, providerId: "openai", keys: [{ id: "k1", secret: "test-key" }] };
    store.write("openai", full);
    store.write("openai", full);
    fs.unlinkSync(file);
    assert.throws(() => store.removeEmpty("openai"), /still holds 1 key/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(storage.backupPathFor(file), "utf8")), full);
    store.read("openai");
    store.write("openai", { ...full, keys: [] });
    store.removeEmpty("openai");
    assert.deepEqual(store.listFiles(), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("reserved configuration names cannot address pool files on case-insensitive filesystems", () => {
  const dir = tempDir();
  try {
    const store = storage.createStore(dir);
    for (const id of ["providers", "Providers", "MODEL-OVERRIDES"]) {
      assert.throws(() => store.file(id), /invalid pool provider id/i);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
