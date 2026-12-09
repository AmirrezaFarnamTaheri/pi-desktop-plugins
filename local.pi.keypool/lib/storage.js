"use strict";

/**
 * Pool persistence.
 *
 * Keys live in the plugin's own data directory, one JSON file per provider, so
 * they never travel through host plugin settings (which are plaintext too, but
 * are read and written by code this plugin does not own).
 *
 * Every operation here is deliberately **synchronous**. The pool file is read and
 * written on the request path, inside the host's credential hook, and callers
 * re-read the file immediately after a write to build their reply. A queued or
 * deferred write would make that read return the pre-write state, so the plugin
 * would answer with stale rotation data. `fs.writeFileSync` + `renameSync` is
 * atomic enough for the single-threaded case, and the temp name carries a
 * counter so two saves in the same millisecond cannot collide.
 *
 * The files are created with mode 0600. This is plaintext at rest: the plugin has
 * no access to the OS keychain, and the README says so plainly rather than
 * implying encryption that does not exist.
 *
 * Two shapes below are borrowed from SwitchAI-Account-Manager (re-implemented,
 * not copied) because a Windows store file is not the quiet thing a POSIX one is:
 *
 *   - **Quarantine and recover.** A pool file that will not parse is renamed to
 *     `<name>.corrupt-<timestamp>`, then `<name>.bak` is tried, and only then
 *     does the reader settle for an empty document. One bad byte must not take
 *     the pool out of service until somebody repairs the file by hand — and the
 *     reader reports which of the three paths it took.
 *   - **Retry the replace.** Windows indexers, antivirus and backup agents open
 *     a file to read it and hold it open for a moment. Renaming onto a file held
 *     that way fails with `EPERM`, `EACCES` or `EBUSY` (access denied, sharing
 *     violation, lock violation) for no reason the operator can act on, so the
 *     rename is retried a bounded number of times with a short delay before the
 *     original error is reported. One `.bak` of the file being replaced is kept
 *     beforehand, which is what makes the recovery path above reachable.
 *   - **Break an abandoned lock.** `<name>.json.lock` is created exclusively, so a
 *     writer that dies inside the critical section leaves the provider locked
 *     forever. The lock names its owner's pid; a lock whose owner is gone — or
 *     that is older than `STALE_LOCK_MS` — is removed before the next attempt, and
 *     the removal is reported. A lock held by a live process is still an error.
 *
 * No dependency, no child process, and no file handle is held open across calls.
 */

const fs = require("node:fs");
const path = require("node:path");
const durable = require("./durable-file.cjs");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Windows holds files open briefly; five tries at 50 ms covers one indexer pass. */
const RENAME_RETRY_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 50;
/** EPERM/EACCES = access denied, EBUSY = sharing or lock violation. */
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Suffix constants, exported so a test can name a file without re-deriving it. */
const BACKUP_SUFFIX = ".bak";
const CORRUPT_SUFFIX = ".corrupt-";
const LOCK_SUFFIX = ".lock";
/**
 * How long a `<file>.lock` may sit before it is treated as abandoned, even when
 * the pid it names still exists somewhere on the machine. A pid is only an
 * identity until the process exits and the number is handed to something else,
 * so an age bound is the only check that cannot be fooled by pid reuse.
 */
const STALE_LOCK_MS = 10 * 60_000;

/** Observable counters: "the write succeeded" is not enough to diagnose Windows. */
const stats = {
  writes: 0,
  renameRetries: 0,
  renameFailures: 0,
  backups: 0,
  quarantined: 0,
  recoveries: 0,
  staleLocksCleared: 0,
};

function getStats() {
  return { ...stats };
}

function resetStats() {
  for (const name of Object.keys(stats)) stats[name] = 0;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

function safeId(value) {
  const raw = String(value ?? "").trim();
  // Provider ids come from the manifest regex ([a-zA-Z][a-zA-Z0-9_-]{0,63}),
  // but a pool file name is built from it, so re-check instead of trusting it.
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(raw) ? raw : null;
}

function poolFile(dir, providerId) {
  const id = safeId(providerId);
  if (!id) throw new Error(`Invalid provider id: ${providerId}`);
  return path.join(dir, `${id}.json`);
}

/* ----------------------------------------------------------- windows helpers */

/**
 * Sleep without a dependency and without spawning anything.
 *
 * `Atomics.wait` is a real sleep: unlike a spin loop it yields the thread, so the
 * indexer or scanner that is holding the file open can actually finish. The spin
 * is only reached if `SharedArrayBuffer` were ever unavailable.
 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return;
  } catch {
    /* fall through to the bounded spin below */
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* last resort */
  }
}

/**
 * Rename, retrying the three codes a Windows lock produces.
 *
 * Returns the number of retries it took (0 when the first attempt worked). A
 * code that is not retryable, or a fifth failure, rethrows the original error
 * untouched: the caller must be able to report what the filesystem said, not a
 * wrapped guess.
 */
function renameWithRetry(from, to) {
  let lastError = null;
  for (let attempt = 1; attempt <= RENAME_RETRY_ATTEMPTS; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return attempt - 1;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_RETRY_ATTEMPTS) break;
      stats.renameRetries += 1;
      sleepSync(RENAME_RETRY_DELAY_MS);
    }
  }
  stats.renameFailures += 1;
  throw lastError;
}

/* --------------------------------------------------------------- stale locks */

/** Is a process with this pid running? EPERM means it exists but is not ours. */
function processIsRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

/**
 * Why a `<file>.lock` should be considered abandoned, or null when it is live.
 *
 * A writer records its pid in the lock, so a lock whose owner is gone is a lock
 * nobody will ever release: before this check, one crashed write disabled that
 * provider for good — `onProviderOAuth` refused every request with "Store locked by
 * another writer" and no code path could clear it. A pid is not proof of anything
 * on its own (numbers are reused), so an age bound applies as well: past
 * `STALE_LOCK_MS` the lock is abandoned whatever the pid says.
 */
function staleLockReason(file, now) {
  const lock = `${file}${LOCK_SUFFIX}`;
  let stat;
  try {
    stat = fs.statSync(lock);
  } catch {
    return null;
  }
  let owner = null;
  try {
    owner = fs.readFileSync(lock, "utf8").trim();
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    // An unreadable lock is not something to guess about: leave it, and let the
    // explicit "verify the writer is stopped" message stand.
    return null;
  }
  const age = Math.max(0, wallClock(now) - Number(stat.mtimeMs || 0));
  const pid = Number.parseInt(owner, 10);
  if (Number.isInteger(pid) && pid > 0 && !processIsRunning(pid)) {
    return `its owner (pid ${pid}) is not running; the lock is ${Math.round(age / 1000)}s old`;
  }
  if (age > STALE_LOCK_MS) {
    return `it is ${Math.round(age / 1000)}s old, past the ${STALE_LOCK_MS / 1000}s abandonment bound`;
  }
  return null;
}

/**
 * Remove an abandoned lock. Returns the reason when it removed one, else null.
 *
 * The lock is deleted before the caller tries to take it, so a stale lock from a
 * crashed writer costs one `stat` and one `unlink` instead of failing forever.
 */
function breakStaleLock(file, now) {
  const reason = staleLockReason(file, now);
  if (!reason) return null;
  try {
    fs.unlinkSync(`${file}${LOCK_SUFFIX}`);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  stats.staleLocksCleared += 1;
  return reason;
}

/** The wall clock, with an injectable override so a test can age a lock. */
function wallClock(now) {
  const value = Number(now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}
/**
 * Flush one path to disk. Open, flush, close — a handle is never held across
 * calls, and a platform that refuses the flush (a directory on Windows, an
 * unknown code page on some mounts) is reported by returning false rather than
 * failing a write whose data is already in place.
 */
function fsyncPath(target, flags) {
  let handle = null;
  try {
    handle = fs.openSync(target, flags);
    fs.fsyncSync(handle);
    return true;
  } catch {
    return false;
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {
        /* already closed */
      }
    }
  }
}

/** Best-effort directory flush: Windows does not allow opening a directory. */
function fsyncDirectory(dir) {
  return fsyncPath(dir, "r");
}

/* ----------------------------------------------------------- read and repair */

function readTextFile(file) {
  return durable.readText(file, MAX_FILE_BYTES);
}

function backupPathFor(file) {
  return `${file}${BACKUP_SUFFIX}`;
}

/**
 * `<name>.corrupt-<timestamp>`, with the timestamp in a form Windows accepts:
 * `:` and `.` are illegal in a file name there, so an ISO string is flattened
 * rather than trimmed to something ambiguous.
 */
function quarantinePathFor(file, date) {
  const stamp = (date instanceof Date ? date : new Date()).toISOString().replace(/[:.]/g, "-");
  const base = `${file}${CORRUPT_SUFFIX}${stamp}`;
  if (!fs.existsSync(base)) return base;
  // Two corruptions inside one millisecond must not overwrite each other.
  for (let attempt = 2; attempt < 100; attempt += 1) {
    const candidate = `${base}-${attempt}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}-${process.pid}`;
}

/** Move an unreadable file out of the way so the pool keeps working. */
function quarantineFile(file, date) {
  const target = quarantinePathFor(file, date);
  try {
    renameWithRetry(file, target);
    stats.quarantined += 1;
    return { path: target, error: null };
  } catch (error) {
    return { path: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Read one JSON document, repairing what can be repaired.
 *
 * Returns `{ value, source, file, quarantined, backup, reason, droppedSave }`:
 *
 *   `source: "absent"`   — no file or usable backup yet.
 *   `source: "file"`     — the pool file parsed.
 *   `source: "backup"`   — a valid backup was used for a missing or corrupt
 *                          primary; restoration is attempted without replacing the backup.
 *   `source: "empty"`    — the pool file was corrupt and there is no usable
 *                          `.bak`: an empty document, reported as such.
 *
 * `droppedSave` is the quarantined file whose save the recovery could not carry
 * over. A `.bak` is always one save behind, so recovering from it loses the most
 * recent one — the bytes are kept in that file, but a result that only says
 * "recovered" reads as "nothing was lost", and that is the difference between an
 * operator checking the file and never knowing.
 *
 * A structural problem (an absurdly large file) still throws: that is not a
 * corruption to route around, it is a file this plugin must not load.
 */
function readJsonReported(file, validate = () => true) {
  let raw = null;
  let reason = null;
  try { raw = readTextFile(file); }
  catch (error) {
    if (error?.code !== "INVALID_UTF8") throw error;
    reason = "Invalid UTF-8 document";
  }
  let quarantine = { path: null, error: null };
  if (raw !== null) {
    if (Buffer.byteLength(raw, "utf8") > MAX_FILE_BYTES) {
      throw new Error(`${path.basename(file)} is larger than ${MAX_FILE_BYTES} bytes; refusing to load it.`);
    }
    try {
      const value = JSON.parse(raw);
      if (!validate(value)) throw new Error("Invalid pool document schema");
      return { value, source: "file", file, quarantined: null, backup: null, reason: null };
    } catch (cause) {
      reason = cause instanceof SyntaxError ? "Invalid JSON document" : "Invalid pool document schema";
    }
  }
  if (reason) quarantine = quarantineFile(file);

  const backup = backupPathFor(file);
  let backupRaw = null;
  let backupUnreadable = false;
  try {
    backupRaw = readTextFile(backup);
  } catch {
    backupUnreadable = true;
  }

  if (backupRaw !== null && Buffer.byteLength(backupRaw, "utf8") <= MAX_FILE_BYTES) {
    let value;
    let valid = false;
    try {
      value = JSON.parse(backupRaw);
      valid = validate(value);
    } catch {
      /* the backup is corrupt too */
    }
    if (valid) {
      let restoreError = null;
      // Do not save over a primary that failed quarantine: writeJsonAtomic would
      // back up the corrupt bytes over the good backup. A missing primary can be
      // restored atomically without touching .bak.
      if (!fs.existsSync(file)) {
        try {
          writeJsonAtomic(file, value, { skipBackup: true });
        } catch (error) {
          restoreError = error instanceof Error ? error.message : String(error);
        }
      }
      stats.recoveries += 1;
      return {
        value, source: "backup", file, quarantined: quarantine.path, backup,
        reason: reason || "primary file is missing", quarantineError: quarantine.error, restoreError,
        // The backup is one save behind: whatever the corrupt primary held is not
        // in the document returned here. It survives in the quarantined file, and
        // the caller is told which one.
        droppedSave: quarantine.path || null,
      };
    }
  }

  if (!reason && raw === null && backupRaw === null && !backupUnreadable) {
    return { value: null, source: "absent", file, quarantined: null, backup: null, reason: null };
  }
  if (!reason && raw === null) reason = "Backup exists but is unreadable or invalid";
  return {
    value: null, source: "empty", file, quarantined: quarantine.path, backup: null, reason,
    quarantineError: quarantine.error,
    // Nothing was recovered at all, so the quarantined file is the only copy of
    // what was there. Say so in the same field the recovery path uses.
    droppedSave: quarantine.path || null,
  };
}

/** The parsed document only (see `readJsonReported` for the path taken). */
function readJson(file) {
  return readJsonReported(file).value;
}

/* ---------------------------------------------------------------- writing */

function writeJsonAtomic(file, value, { validate = () => true, skipBackup = false } = {}) {
  if (!validate(value)) throw new Error("Invalid pool document schema; refusing to write");
  const payload = JSON.stringify(value, null, 2) + "\n";
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > MAX_FILE_BYTES) throw new Error(path.basename(file) + " would exceed " + MAX_FILE_BYTES + " bytes; refusing to save it.");
  let previous = null;
  if (!skipBackup) {
    let raw = null;
    try { raw = readTextFile(file); }
    catch (error) { if (error?.code !== "INVALID_UTF8") throw error; }
    if (raw !== null) {
      try { if (validate(JSON.parse(raw))) previous = raw; } catch { /* preserve the last valid backup */ }
    }
  }
  const retries = durable.atomicWrite(file, payload, { mode: FILE_MODE, replace: renameWithRetry });
  // Only publish a backup of previously validated bytes. If updating the backup
  // fails, the new primary is durable and the older backup remains untouched.
  let backedUp = false;
  if (previous !== null) {
    try {
      durable.atomicWrite(backupPathFor(file), previous, { mode: FILE_MODE });
      backedUp = true;
      stats.backups += 1;
    } catch { /* prior backup remains usable */ }
  }
  stats.writes += 1;
  return { file, bytes, retries, backedUp };
}

/* ------------------------------------------------------------------- store */

function createStore(dir, options) {
  ensureDir(dir);
  const settings = options && typeof options === "object" ? options : {};
  const onReport = typeof settings.onReport === "function" ? settings.onReport : null;
  const validPool = (providerId) => (value) => Boolean(value && typeof value === "object" &&
    value.version === 1 && Array.isArray(value.keys) &&
    (value.providerId === undefined || value.providerId === providerId) &&
    value.keys.length <= 50 && value.keys.every(key => key && typeof key === "object" && !Array.isArray(key) &&
      typeof key.id === "string" && key.id.length > 0 && typeof key.secret === "string" &&
      (key.enabled === undefined || typeof key.enabled === "boolean")) &&
    new Set(value.keys.map(key => key.id)).size === value.keys.length &&
    (value.migrationReceipts === undefined || (Array.isArray(value.migrationReceipts) &&
      value.migrationReceipts.length <= 1024 &&
      value.migrationReceipts.every(r => r && typeof r.source === "string" && safeId(r.source) &&
        typeof r.fingerprint === "string" && /^[a-f0-9]{64}$/.test(r.fingerprint)) &&
      new Set(value.migrationReceipts.map(r => r.source + ":" + r.fingerprint)).size === value.migrationReceipts.length)));
  const notify = (report) => {
    if (!onReport) return;
    if (report.source === "file" || report.source === "absent") return;
    try {
      onReport(report);
    } catch {
      /* a broken reporter must not break the read */
    }
  };

  const held = new Set();
  function withLock(providerId, fn) {
    const file = poolFile(dir, providerId);
    if (held.has(file)) throw new Error("Store locked by this transaction; nested explicit locks are not allowed.");
    // A lock left behind by a process that died inside the critical section used
    // to disable this provider for good: every later read and every credential
    // request failed with "Store locked by another writer" and nothing could clear
    // it. Clear a lock whose owner is gone, or that is past the age bound.
    const cleared = breakStaleLock(file);
    if (cleared) notify({ source: "lock", file, reason: cleared });
    return durable.withLock(file, () => {
      held.add(file);
      try { return fn(); }
      finally { held.delete(file); }
    });
  }
  // Internal calls made by an existing synchronous transaction reuse its lock.
  const access = (providerId, fn) => held.has(poolFile(dir, providerId)) ? fn() : withLock(providerId, fn);
  function withLocks(providerIds, fn) {
    const ids = [...new Set(providerIds)].sort();
    const acquire = index => index === ids.length ? fn() : withLock(ids[index], () => acquire(index + 1));
    return acquire(0);
  }
  function reported(providerId) {
    const report = access(providerId, () => readJsonReported(poolFile(dir, providerId), validPool(providerId)));
    notify(report);
    return report;
  }

  return {
    dir,
    file: (providerId) => poolFile(dir, providerId),
    withLock,
    withLocks,
    /** Recovery can rename and restore files, so even reads participate. */
    read(providerId) { return reported(providerId).value; },
    readReported: reported,
    write(providerId, value) {
      return access(providerId, () => writeJsonAtomic(poolFile(dir, providerId), value, { validate: validPool(providerId) }));
    },
    remove(providerId) {
      return access(providerId, () => {
        const file = poolFile(dir, providerId);
        // Remove the backup first so a crash after removing the primary cannot
        // resurrect the deleted pool on the next read.
        for (const target of [backupPathFor(file), file]) {
          try { fs.unlinkSync(target); }
          catch (error) { if (!error || error.code !== "ENOENT") throw error; }
        }
      });
    },
    listFiles() {
      try {
        return [...new Set(fs.readdirSync(dir)
          .filter(name => /\.json(?:\.bak)?$/.test(name))
          .map(name => name.replace(/\.json(?:\.bak)?$/, ""))
          .filter(id => safeId(id)))].sort();
      } catch {
        return [];
      }
    },
  };
}

module.exports = {
  createStore,
  ensureDir,
  writeJsonAtomic,
  readJson,
  readJsonReported,
  renameWithRetry,
  backupPathFor,
  quarantinePathFor,
  poolFile,
  safeId,
  getStats,
  resetStats,
  sleepSync,
  FILE_MODE,
  DIR_MODE,
  MAX_FILE_BYTES,
  RENAME_RETRY_ATTEMPTS,
  RENAME_RETRY_DELAY_MS,
  RETRYABLE_RENAME_CODES,
  BACKUP_SUFFIX,
  CORRUPT_SUFFIX,
  LOCK_SUFFIX,
  STALE_LOCK_MS,
  staleLockReason,
  breakStaleLock,
};
