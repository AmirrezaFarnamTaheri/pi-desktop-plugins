"use strict";

/**
 * Ownership-aware locking for one pool file.
 *
 * `durable-file.cjs` is a byte-synced copy of `shared/durable-file.cjs` (three
 * plugins ship it), so the lock protocol that the pool needs cannot live there
 * without rewriting every copy. It lives here instead: same suffix, same message,
 * a protocol that cannot delete a lock it does not own.
 *
 * The lock is `<file>.lock`, and it records an owner identity — a random token
 * minted for each acquisition, plus the pid and the host for the operator's benefit.
 * Two rules hold the scheme together:
 *
 *   1. **Only a lock whose owner is gone is reclaimed.** The decision belongs to the
 *      caller (`isAbandoned`) and elapsed time is not part of it: a writer paused for
 *      an hour inside a slow fsync is still writing, and dispossessing it is how one
 *      pool file gets two writers and one lost save. A reused pid can then only make
 *      a dead writer's lock look *live*, which costs a refusal and a manual removal —
 *      never a corrupted pool.
 *   2. **Nothing is deleted at a path that can be replaced under the check.** A
 *      read-then-`unlink` is racy: the path can be swapped between the two calls,
 *      which is exactly how a reclaimer deleted the fresh lock of the writer that
 *      beat it. So reclamation and release first **rename** the lock to a private
 *      path built from a fresh uuid — `rename` is atomic, so exactly one caller can
 *      win — then verify the identity of the record they actually moved, and only
 *      then unlink that private path, which no other process can name. A record that
 *      is not the one they decided about is put back, never deleted.
 *
 * On a filesystem without hard links the restore falls back to a rename guarded by
 * an existence check, which is the most such a filesystem allows.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const LOCK_SUFFIX = ".lock";
const LOCK_RECORD_VERSION = 1;

function lockPathFor(file) {
  return String(file) + LOCK_SUFFIX;
}

function lockRecordText(token) {
  return JSON.stringify({
    version: LOCK_RECORD_VERSION,
    token,
    pid: process.pid,
    host: os.hostname(),
    createdAt: Date.now(),
  }) + "\n";
}

/**
 * What a lock record says. A record written by an older version holds nothing but
 * a pid, and is read as `legacy: true` so no caller can mistake it for an identity
 * it can verify.
 */
function parseLockRecord(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { token: null, pid: null, host: null, legacy: true };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && typeof parsed.token === "string" && parsed.token) {
      const pid = Number(parsed.pid);
      return {
        token: parsed.token,
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        host: typeof parsed.host === "string" ? parsed.host : null,
        legacy: false,
      };
    }
  } catch { /* a pre-token lock holds nothing but its pid */ }
  const pid = Number.parseInt(text, 10);
  return { token: null, pid: Number.isInteger(pid) && pid > 0 ? pid : null, host: null, legacy: true };
}

/**
 * What identifies one lock file's contents.
 *
 * A token is minted per acquisition, so two records never share one. A legacy
 * record carries a pid and nothing else, so its size and mtime are folded in: not
 * proof either, but enough to notice that the path holds a different file than the
 * one that was observed.
 */
function lockIdentityOf(record, stat, raw) {
  if (record.token) return `token:${record.token}`;
  const size = stat ? Number(stat.size) || 0 : 0;
  const mtime = stat ? Math.round(Number(stat.mtimeMs) || 0) : 0;
  return `raw:${raw}|${size}|${mtime}`;
}

/** Read a lock file, or null when there is none (or it cannot be read). */
function observeLock(lock) {
  const target = String(lock || "");
  if (!target) return null;
  let stat;
  try { stat = fs.lstatSync(target); } catch { return null; }
  if (!stat || !stat.isFile()) return null;
  let raw;
  try { raw = String(fs.readFileSync(target, "utf8")).trim(); } catch { return null; }
  const record = parseLockRecord(raw);
  return {
    lock: target,
    raw,
    record,
    token: record.token,
    pid: record.pid,
    host: record.host,
    identity: lockIdentityOf(record, stat, raw),
    mtimeMs: Number(stat.mtimeMs) || 0,
    size: Number(stat.size) || 0,
  };
}

function storeLockedError() {
  return Object.assign(
    new Error("Store locked by another writer; retry later. Verify a crashed writer is stopped before removing its lock."),
    { code: "STORE_LOCKED" },
  );
}

/**
 * Put a claimed lock record back at `<file>.lock`.
 *
 * `link` fails with `EEXIST` instead of replacing, so a newer lock is never
 * clobbered. A record that cannot be put back at all is left at its private claim
 * path: a stray file in the data directory is recoverable, a silently missing lock
 * is not.
 */
function restoreLock(claim, lock) {
  try {
    fs.linkSync(claim, lock);
    try { fs.unlinkSync(claim); } catch { /* private copy */ }
    return true;
  } catch (error) {
    if (error && error.code === "EEXIST") {
      // Somebody already took the path with a newer lock: the newer lock wins, and
      // our private copy describes a record that has been replaced.
      try { fs.unlinkSync(claim); } catch { /* private copy */ }
      return false;
    }
    if (!observeLock(lock)) {
      try { fs.renameSync(claim, lock); return true; } catch { /* keep the copy */ }
    }
    return false;
  }
}

/**
 * Remove a lock that was decided to be abandoned — without ever deleting a lock
 * that replaced it.
 *
 * `observation` is the `observeLock` result the decision was made from. The path is
 * renamed to a private claim name first (atomic: one winner), the moved record is
 * then compared with the observed identity, and only a matching record is deleted.
 * A record that does not match was taken by another writer between the check and
 * the rename, so it is put back.
 *
 * @returns {{removed: boolean, restored: boolean, reason: string|null}}
 */
function claimAbandonedLock(lock, observation, reason) {
  const target = String(lock || "");
  const seen = observation && typeof observation === "object" ? observation : null;
  if (!target || !seen) return { removed: false, restored: false, reason: null };
  const claim = `${target}.${crypto.randomUUID()}.reclaim`;
  try {
    fs.renameSync(target, claim);
  } catch (error) {
    // Somebody else claimed it first, which is the outcome this protocol wants.
    if (error && error.code === "ENOENT") return { removed: false, restored: false, reason: null };
    throw error;
  }
  const moved = observeLock(claim);
  if (!moved || moved.identity !== seen.identity) {
    return { removed: false, restored: restoreLock(claim, target), reason: null };
  }
  try { fs.unlinkSync(claim); }
  catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  return { removed: true, restored: false, reason: reason || "its owner is not running" };
}

/**
 * Observe, decide, claim.
 *
 * `isAbandoned(observation)` returns the reason the lock may be broken, or null to
 * leave it alone; the policy lives in the caller because only the caller knows what
 * it can prove about an owner.
 */
function reclaimLock(lock, isAbandoned) {
  if (typeof isAbandoned !== "function") return { removed: false, restored: false, reason: null };
  const observation = observeLock(lock);
  if (!observation) return { removed: false, restored: false, reason: null };
  const reason = isAbandoned(observation);
  if (!reason) return { removed: false, restored: false, reason: null };
  return claimAbandonedLock(lock, observation, reason);
}

/**
 * Give the lock back, and only if it is still ours.
 *
 * The release renames the lock to a private path named after the caller's own
 * token, so the file it later unlinks cannot be another writer's. When the moved
 * record is not ours — our lock was replaced while we were inside the section —
 * the record is put back instead of deleted.
 *
 * @returns {"released"|"missing"|"replaced"}
 */
function releaseLock(lock, token) {
  const target = String(lock || "");
  if (!target) return "missing";
  const claim = `${target}.${token || crypto.randomUUID()}.release`;
  try {
    fs.renameSync(target, claim);
  } catch (error) {
    // Already gone: a reclaimer took it, so there is nothing of ours to release.
    if (error && error.code === "ENOENT") return "missing";
    throw error;
  }
  const moved = observeLock(claim);
  if (!moved || moved.token !== token) {
    restoreLock(claim, target);
    return "replaced";
  }
  try { fs.unlinkSync(claim); }
  catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  return "released";
}

/**
 * Run `fn` with the lock held.
 *
 * `options.isAbandoned(observation)` decides whether an existing lock may be
 * reclaimed; `options.onReclaim(reason, lock)` hears about it so the removal is
 * reported rather than silent. A crashed writer's lock is reclaimed once and the
 * acquisition retried once; anything else is a `STORE_LOCKED` refusal.
 */
function withLock(file, fn, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const settings = options && typeof options === "object" ? options : {};
  const isAbandoned = typeof settings.isAbandoned === "function" ? settings.isAbandoned : null;
  const onReclaim = typeof settings.onReclaim === "function" ? settings.onReclaim : null;
  const lock = lockPathFor(file);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = crypto.randomUUID();
    let fd;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      // A lock left behind by a writer that died used to disable this provider for
      // good. It is reclaimed once, under the caller's policy, and never because of
      // its age.
      const reclaimed = attempt === 0 && isAbandoned ? reclaimLock(lock, isAbandoned) : null;
      if (!reclaimed || !reclaimed.removed) throw storeLockedError();
      if (onReclaim) {
        try { onReclaim(reclaimed.reason, lock); } catch { /* a broken reporter must not break the writer */ }
      }
      continue;
    }
    try {
      // The record is flushed before the section runs: a crash inside the section
      // then leaves a lock the next writer can identify and reclaim.
      fs.writeFileSync(fd, lockRecordText(token), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
      try { fs.unlinkSync(lock); } catch { /* the record was never written */ }
      throw error;
    }
    try { return fn(); }
    finally { releaseLock(lock, token); }
  }
  throw storeLockedError();
}

module.exports = {
  withLock,
  releaseLock,
  observeLock,
  claimAbandonedLock,
  reclaimLock,
  parseLockRecord,
  lockPathFor,
  LOCK_SUFFIX,
  LOCK_RECORD_VERSION,
};
