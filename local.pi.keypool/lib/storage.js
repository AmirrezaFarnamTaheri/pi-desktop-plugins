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
 */

const fs = require("node:fs");
const path = require("node:path");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

let tempCounter = 0;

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

function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_FILE_BYTES) {
    throw new Error(`${path.basename(file)} is larger than ${MAX_FILE_BYTES} bytes; refusing to load it.`);
  }
  try {
    return JSON.parse(raw);
  } catch (cause) {
    // Name the file: "Unexpected end of JSON input" on its own cannot be acted on,
    // and a corrupt pool file is the one error an operator has to find by path.
    throw new Error(
      `${path.basename(file)} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

function writeJsonAtomic(file, value) {
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_FILE_BYTES) {
    throw new Error(`${path.basename(file)} would exceed ${MAX_FILE_BYTES} bytes; refusing to save it.`);
  }
  tempCounter += 1;
  const temp = `${file}.${process.pid}.${tempCounter}.tmp`;
  try {
    fs.writeFileSync(temp, payload, { encoding: "utf8", mode: FILE_MODE });
    fs.renameSync(temp, file);
  } catch (error) {
    // Never leave a half-written temp file behind on failure.
    try {
      fs.unlinkSync(temp);
    } catch {
      /* the temp file may never have been created */
    }
    throw error;
  }
  try {
    // rename() keeps the temp file's mode, but make the intent explicit on
    // filesystems that widen it.
    fs.chmodSync(file, FILE_MODE);
  } catch {
    /* chmod is best effort outside POSIX; Windows has no POSIX mode bits */
  }
}

function createStore(dir) {
  ensureDir(dir);
  return {
    dir,
    file: (providerId) => poolFile(dir, providerId),
    read(providerId) {
      return readJson(poolFile(dir, providerId));
    },
    write(providerId, value) {
      writeJsonAtomic(poolFile(dir, providerId), value);
    },
    remove(providerId) {
      const file = poolFile(dir, providerId);
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
      }
    },
    listFiles() {
      try {
        return fs
          .readdirSync(dir)
          .filter((name) => name.endsWith(".json"))
          .map((name) => name.slice(0, -".json".length));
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
  poolFile,
  safeId,
  FILE_MODE,
  MAX_FILE_BYTES,
};
