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
 *     forever. The lock records its owner — a token minted per acquisition, plus the
 *     pid and the host — and a lock is reclaimed only when its record names this
 *     host and a pid that is not running here. A record that names another host, or
 *     that carries no token at all (a pid-only file from an older build), is left
 *     for the operator. Elapsed time is not evidence: a writer paused for an
 *     hour inside a slow `fsync` still owns its lock, and dispossessing it is how
 *     one pool file ends up with two writers. See `lib/owner-lock.cjs` for the
 *     rename-and-verify protocol that makes the removal and the release safe
 *     against a lock that was replaced in between.
 *
 * No dependency, no child process, and no file handle is held open across calls.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const durable = require("./durable-file.cjs");
// The lock is plugin-local: `durable-file.cjs` is a byte-synced copy of a module
// three plugins share, and the ownership-aware protocol below cannot live there
// without rewriting every copy of it.
const locks = require("./owner-lock.cjs");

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

const CONFIG_FILE_IDS = new Set(["providers", "model-overrides", "settings-pool-owners"]);

function poolFile(dir, providerId) {
  const id = safeId(providerId);
  if (!id || CONFIG_FILE_IDS.has(id.toLowerCase())) throw new Error(`Invalid pool provider id: ${providerId}`);
  return path.join(dir, `${id}.json`);
}

/** Lock IDs share the JSON filename namespace but may name configuration files. */
function lockFile(dir, providerId) {
  const id = safeId(providerId);
  if (!id) throw new Error(`Invalid provider lock id: ${providerId}`);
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
 * Why a `<file>.lock` may be broken, or null when it must be left alone.
 *
 * A writer records its pid in the lock, so a lock whose owner is gone is a lock
 * nobody will ever release: before this check, one crashed write disabled that
 * provider for good — `onProviderOAuth` refused every request with "Store locked by
 * another writer" and no code path could clear it.
 *
 * Only a dead owner is evidence. Age is not: this used to hand a lock over after
 * ten minutes, which dispossessed a writer that was merely paused inside a slow
 * `fsync`, let a second writer in, and left the first overwriting the pool and
 * deleting the replacement lock on its way out. A pid is not proof either — numbers
 * are reused — and a reused number can only make a dead writer's lock look live,
 * which costs a refusal and a manual removal instead of a lost save.
 *
 * Two records are therefore not judged at all:
 *
 *   - **A record that names another host.** A shared data directory is written by
 *     more than one machine, and this process cannot ask another host whether its
 *     pid is running.
 *   - **A record that names no owner identity** — a pid-only file, which is what a
 *     build before the token existed left behind, or an empty one from a crash
 *     between create and write. A pid number on its own identifies nobody: it is
 *     reused, and it says nothing about which host wrote it. Such a record is left
 *     for the operator, who can see the machine; guessing at it is how the wrong
 *     writer is dispossessed.
 */
function staleLockReason(file, now, observation) {
  const seen = observation || locks.observeLock(`${file}${LOCK_SUFFIX}`);
  if (!seen) return null;
  // No token means no identity that could be verified, so there is nothing here to
  // judge. See `locks.parseLockRecord`: token-less records are reported as legacy.
  if (!seen.token) return null;
  if (seen.host && seen.host !== os.hostname()) return null;
  const age = Math.max(0, wallClock(now) - Number(seen.mtimeMs || 0));
  const pid = Number(seen.pid);
  if (Number.isInteger(pid) && pid > 0 && !processIsRunning(pid)) {
    return `its owner (pid ${pid}) is not running; the lock is ${Math.round(age / 1000)}s old`;
  }
  return null;
}

/**
 * Remove an abandoned lock. Returns the reason when it removed one, else null.
 *
 * The reclamation is ownership-aware: `locks.reclaimLock` renames the lock to a
 * private claim path first and only deletes the record it verified, so a lock that
 * a faster writer acquired in the meantime is put back instead of removed.
 */
function breakStaleLock(file, now) {
  const result = locks.reclaimLock(`${file}${LOCK_SUFFIX}`, (observation) => staleLockReason(file, now, observation));
  if (!result.removed) return null;
  stats.staleLocksCleared += 1;
  return result.reason;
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

// A successful backup recovery does not acknowledge the lost generation.
// An operator must explicitly recover or archive quarantined copies first.
function hasQuarantine(file) {
  const prefix = (path.basename(file) + CORRUPT_SUFFIX).toLowerCase();
  try {
    return fs.readdirSync(path.dirname(file)).some(name => name.toLowerCase().startsWith(prefix));
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Take `<name>.corrupt-<timestamp>`, with the timestamp in a form Windows accepts:
 * `:` and `.` are illegal in a file name there, so an ISO string is flattened
 * rather than trimmed to something ambiguous.
 *
 * The name is **claimed** (`open … wx`), not merely chosen. Asking whether a path
 * existed and then renaming onto it was a window: two corruptions reported in the
 * same millisecond both picked the same free name, and the second rename overwrote
 * the first — the only bytes of a save that did not parse. An exclusive create is a
 * decision, so exactly one caller can own a name.
 */
function quarantinePathFor(file, date) {
  const stamp = (date instanceof Date ? date : new Date()).toISOString().replace(/[:.]/g, "-");
  const base = `${file}${CORRUPT_SUFFIX}${stamp}`;
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const candidate = attempt === 1 ? base : `${base}-${attempt}`;
    if (claimPath(candidate)) return candidate;
  }
  // A hundred corruptions of one file inside one millisecond: name the claim after
  // this process rather than hand back a path somebody else already owns.
  const fallback = `${base}-${process.pid}`;
  if (claimPath(fallback)) return fallback;
  throw new Error(`No free quarantine name for ${path.basename(file)}`);
}

/** Create `target` exclusively: true when this caller now owns the name. */
function claimPath(target) {
  let handle = null;
  try {
    handle = fs.openSync(target, "wx", FILE_MODE);
    return true;
  } catch (error) {
    if (error && error.code === "EEXIST") return false;
    throw error;
  } finally {
    if (handle !== null) {
      try { fs.closeSync(handle); } catch { /* already closed */ }
    }
  }
}

/**
 * Move an unreadable file out of the way so the pool keeps working.
 *
 * The name was claimed before the rename, so the bytes can only land where this
 * caller owns the path. A rename that fails gives the (still empty) claim back:
 * nothing moved, and a stray empty `.corrupt-` file would read as a save that
 * failed to parse.
 */
function quarantineFile(file, date) {
  const target = quarantinePathFor(file, date);
  try {
    renameWithRetry(file, target);
    stats.quarantined += 1;
    return { path: target, error: null };
  } catch (error) {
    try { fs.unlinkSync(target); } catch { /* the claim itself is harmless */ }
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
// Configuration recovery is not consent to reuse the older destination.
function hasPendingRecovery(file) {
  try {
    fs.lstatSync(file + ".recovery-pending");
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function readJsonReported(file, validate = () => true, { requireRecoveryAcknowledgement = false } = {}) {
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
      if (requireRecoveryAcknowledgement && !reason && raw === null) {
        // Publish the marker before restoring the primary. A crash or failed
        // marker write must not turn stale configuration into authorization.
        writeJsonAtomic(file + ".recovery-pending", { reason: "primary file was missing; verify the restored destination" }, { skipBackup: true });
      }
      let restoreError = null;
      // Do not save over a primary that failed quarantine: writeJsonAtomic would
      // back up the corrupt bytes over the good backup. The restore itself is an
      // exclusive create rather than an existence check followed by a write, so a
      // save that landed between reading the backup and publishing it is never
      // replaced by this older document. EEXIST is that outcome, not a failure.
      try {
        writeJsonAtomic(file, value, { skipBackup: true, exclusive: true });
      } catch (error) {
        if (!error || error.code !== "EEXIST") {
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

/**
 * Publish `from` at `to` only when `to` does not exist.
 *
 * `COPYFILE_EXCL` is an exclusive create, so the claim is atomic: two writers
 * racing to restore the same provider produce one file and one `EEXIST`, never one
 * save overwritten by another. `EEXIST` is the answer and is not retried; the three
 * Windows sharing codes are, exactly as for a rename.
 *
 * @returns {number} retries taken
 */
function publishExclusive(from, to) {
  let lastError = null;
  for (let attempt = 1; attempt <= RENAME_RETRY_ATTEMPTS; attempt += 1) {
    try {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      fsyncPath(to, "r");
      return attempt - 1;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      if (code === "EEXIST" || !RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_RETRY_ATTEMPTS) break;
      stats.renameRetries += 1;
      sleepSync(RENAME_RETRY_DELAY_MS);
    }
  }
  if (!lastError || lastError.code !== "EEXIST") stats.renameFailures += 1;
  throw lastError;
}

/**
 * Save one document durably under `<file>`.
 *
 * `exclusive` publishes only when the destination does not exist yet, which is what
 * a recovery from `.bak` needs: it must not replace a save that another writer
 * created after the backup was read.
 */
function writeJsonAtomic(file, value, { validate = () => true, skipBackup = false, exclusive = false } = {}) {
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
  const retries = durable.atomicWrite(file, payload, {
    mode: FILE_MODE,
    replace: exclusive ? publishExclusive : renameWithRetry,
  });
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
  // An injectable clock, so a test can age a lock instead of sleeping on one. It is
  // only used for the age quoted in a report: abandonment is decided by the owner.
  const clock = () => wallClock(settings.now);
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
    const file = lockFile(dir, providerId);
    if (held.has(file)) throw new Error("Store locked by this transaction; nested explicit locks are not allowed.");
    // A lock left behind by a process that died inside the critical section used to
    // disable this provider for good: every later read and every credential request
    // failed with "Store locked by another writer" and nothing could clear it. The
    // reclaim happens inside `locks.withLock`, under this policy, so taking the
    // lock and reclaiming an abandoned one is a single ownership-aware step instead
    // of a "clear, then take" pair that a second writer can slip into.
    return locks.withLock(
      file,
      () => {
        held.add(file);
        try { return fn(); }
        finally { held.delete(file); }
      },
      {
        isAbandoned: (observation) => staleLockReason(file, clock(), observation),
        onReclaim: (reason) => {
          stats.staleLocksCleared += 1;
          notify({ source: "lock", file, reason });
        },
      },
    );
  }
  // Internal calls made by an existing synchronous transaction reuse its lock.
  const access = (providerId, fn) => held.has(lockFile(dir, providerId)) ? fn() : withLock(providerId, fn);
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

  function removeFiles(providerId) {
    const file = poolFile(dir, providerId);
    // Remove the backup first so a crash cannot resurrect a deleted pool.
    for (const target of [backupPathFor(file), file]) {
      try { fs.unlinkSync(target); }
      catch (error) { if (!error || error.code !== "ENOENT") throw error; }
    }
  }

  // Destructive operations must not use the recovery reader: a missing primary
  // after quarantine is not proof that the original pool contained no keys.
  function inspectForRemoval(providerId) {
    const file = poolFile(dir, providerId);
    if (hasQuarantine(file)) {
      throw new Error("Cannot safely remove this provider: quarantined pool data remains. Recover or archive it before retrying; no files were deleted.");
    }
    const inspect = target => {
      try {
        const raw = readTextFile(target);
        if (raw === null) return null;
        const value = JSON.parse(raw);
        if (!validPool(providerId)(value)) throw new Error("invalid pool document");
        return value;
      } catch (error) {
        throw new Error(`Cannot safely remove this provider: its pool could not be read (${error.message || error}). Repair or recover it before retrying; no files were deleted.`);
      }
    };
    const primary = inspect(file);
    const backup = inspect(backupPathFor(file));
    // A valid empty primary is authoritative after intentional key removal.
    // Without a primary, the backup may be the only copy of live credentials.
    const current = primary || backup;
    if (current && current.keys.length) {
      throw new Error(`This provider still holds ${current.keys.length} key(s). Remove every key first; the provider and pool files were retained.`);
    }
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
      return access(providerId, () => removeFiles(providerId));
    },
    removeEmpty(providerId) {
      return access(providerId, () => {
        inspectForRemoval(providerId);
        removeFiles(providerId);
      });
    },
    // Unlike the display list, an unreadable directory must fail closed for
    // allocation. Even a quarantine-only filename reserves that pool ID.
    listReservedIds() {
      return [...new Set(fs.readdirSync(dir).flatMap(name => {
        const match = /^([a-zA-Z][a-zA-Z0-9_-]{0,63})\.json(?:\.bak)?(?:\.corrupt-.+)?$/i.exec(name);
        return match && !CONFIG_FILE_IDS.has(match[1].toLowerCase()) ? [match[1]] : [];
      }))].sort();
    },
    listFiles() {
      try {
        return [...new Set(fs.readdirSync(dir)
          .filter(name => /\.json(?:\.bak)?$/.test(name))
          .map(name => name.replace(/\.json(?:\.bak)?$/, ""))
          .filter(id => safeId(id) && !CONFIG_FILE_IDS.has(id.toLowerCase())))].sort();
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
  hasQuarantine,
  hasPendingRecovery,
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
  staleLockReason,
  breakStaleLock,
};
