"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/** Bounded, strict UTF-8 reads; null means ENOENT, not an arbitrary I/O error. */
function readText(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("Not a regular file");
    const tooLarge = () => new Error(path.basename(file) + " is larger than " + maxBytes + " bytes; refusing to load it.");
    if (stat.size > maxBytes) throw tooLarge();
    const parts = [];
    let total = 0;
    while (total <= maxBytes) {
      const buf = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
      const count = fs.readSync(fd, buf, 0, buf.length, null);
      if (!count) break;
      total += count;
      if (total > maxBytes) throw tooLarge();
      parts.push(buf.subarray(0, count));
    }
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts, total)); }
    catch (cause) { throw Object.assign(new Error("File contains invalid UTF-8", { cause }), { code: "INVALID_UTF8" }); }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function syncDirectory(dir) {
  let fd;
  try { fd = fs.openSync(dir, "r"); fs.fsyncSync(fd); }
  catch { /* directory fsync is unavailable on some filesystems */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Publish a complete flushed document without deleting the old destination. */
function atomicWrite(file, data, { mode = 0o600, replace = fs.renameSync } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temp, "wx", mode);
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const result = replace(temp, file);
    syncDirectory(dir);
    return result;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch { /* never mask the original failure */ }
  }
}

/** Serialize cooperating local writers. A crashed writer leaves a visible lock;
 * recovery requires operator verification, rather than unsafe automatic deletion.
 */
function withLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  let fd;
  try { fd = fs.openSync(lock, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw Object.assign(new Error("Store locked by another writer; retry later. Verify a crashed writer is stopped before removing its lock."), { code: "STORE_LOCKED" });
    throw error;
  }
  try {
    fs.writeFileSync(fd, String(process.pid), "utf8");
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

module.exports = { readText, atomicWrite, withLock };
