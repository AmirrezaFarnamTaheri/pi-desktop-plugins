"use strict";

const { readText, atomicWrite, withLock, isAbandonedLock } = require("./durable-file.cjs");

const MAX_ENTRIES = 1024;
const MAX_BYTES = 256 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;
function valid(key, entry) {
  return typeof key === "string" && DIGEST.test(key) &&
    entry && Number.isSafeInteger(entry.retryAt) && entry.retryAt > 0 &&
    (entry.status === 429 || entry.status === 503);
}

function createCooldownLedger(file) {
  function load(now) {
    try {
      const raw = readText(file, MAX_BYTES);
      if (raw === null) return new Map();
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length > MAX_ENTRIES) throw new Error("Invalid schema");
      const entries = new Map();
      const seen = new Set();
      for (const row of parsed.entries) {
        if (!Array.isArray(row) || row.length !== 2 || !valid(row[0], row[1]) || seen.has(row[0])) throw new Error("Invalid entry");
        seen.add(row[0]);
        if (row[1].retryAt > now) entries.set(row[0], { retryAt: row[1].retryAt, status: row[1].status });
      }
      return entries;
    } catch {
      throw Object.assign(new Error("Quota cooldown ledger is unreadable or invalid; inspect and repair it before polling."), { code: "COOLDOWN_STORE" });
    }
  }

  function lookup(key, now) {
    if (!DIGEST.test(key)) throw new Error("Invalid quota request digest");
    const entries = load(now);
    const hit = entries.get(key);
    if (!hit && entries.size >= MAX_ENTRIES) throw new Error("Quota cooldown ledger is full; wait for an active deadline to expire.");
    return hit || null;
  }

  function record(key, entry, now) {
    if (!valid(key, entry)) throw new Error("Invalid quota cooldown entry");
    return withLock(file, () => {
      const entries = load(now);
      const old = entries.get(key);
      if (old && old.retryAt >= entry.retryAt) return old;
      if (!old && entries.size >= MAX_ENTRIES) throw new Error("Quota cooldown ledger is full");
      if (entry.retryAt > now) entries.set(key, { retryAt: entry.retryAt, status: entry.status });
      atomicWrite(file, JSON.stringify({ version: 1, entries: [...entries].sort((a, b) => a[0].localeCompare(b[0])) }) + "\n");
      return entries.get(key) || null;
    }, { isAbandoned: isAbandonedLock });
  }

  /**
   * The live entries, for a caller that issues many requests in one pass: the
   * disk read (`openSync`/`readSync` + `JSON.parse`) happens once here instead
   * of once per request. `record` still re-reads under the lock, so a write
   * cannot lose another writer's entry.
   */
  function snapshot(now) {
    return load(now);
  }

  return { file, lookup, record, snapshot };
}

module.exports = { createCooldownLedger };
