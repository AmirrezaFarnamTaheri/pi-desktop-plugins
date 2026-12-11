"use strict";

const { createHash } = require("node:crypto");

/**
 * Two-call confirmation gate for irreversible actions.
 *
 * A single-shot destructive tool call has nowhere to interrupt: the model cannot
 * be asked "are you sure" in the middle of a call, and an interactive prompt would
 * be a hook the plugin cannot enforce. What the protocol does allow is requiring
 * the model to say the same thing twice — the first request only arms the action,
 * the second *identical* request within a short window performs it. Repeating a
 * call is cheap; repeating it by accident, in order, inside a window, is not.
 *
 * The module is pure on purpose — no I/O, no timers, no persistence:
 *   - a timer would hold the process open and fire during unload,
 *   - persistence would outlive the reload that follows and leave an armed
 *     destructive action nobody remembers arming,
 * so the caller owns the lifetime and tests inject the clock.
 */

const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_TTL_MS = 120000;

/** Longest key kept verbatim; a longer canonical text is hashed instead. */
const MAX_KEY_CHARS = 512;

/**
 * Per-sighting token for a payload the gate cannot serialise.
 *
 * Every unreadable payload used to share the key `<unreadable>`, so a second,
 * *different* action the user never saw confirmed the first. An unreadable
 * payload is not confirmable at all now: each sighting gets its own marker, so it
 * cannot match another one — or itself. Failing closed is the only safe reading
 * of "the gate cannot see what this action is".
 */
let unreadableSerial = 0;
function unreadableMarker() {
  unreadableSerial += 1;
  return `"<unreadable:${unreadableSerial}>"`;
}

/**
 * Nesting past which a subtree is digested instead of walked. The digest keeps two
 * deep payloads distinct; only what JSON itself cannot render shares a marker.
 */
const MAX_DEPTH = 12;

/**
 * Stable canonical string for an action: object keys in sorted order at every
 * depth, so two structurally identical actions produce the same key whatever
 * order their keys were built in, while different values stay distinct — `5`
 * and `"5"` serialize differently, and `undefined` is marked rather than being
 * folded into `null` the way JSON would.
 *
 * Long texts are hashed rather than truncated. Truncation made correctness depend
 * on where the difference fell: two states that agreed over the first
 * MAX_KEY_CHARS characters shared a key, and the second one confirmed a
 * destructive action the user never saw. A SHA-256 over the whole text cannot
 * collide in any sense that matters here, and the stored key stays short.
 */
function canonicalKey(action) {
  try {
    const text = encode(action, 0, []);
    return text.length > MAX_KEY_CHARS
      ? `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
      : text;
  } catch {
    // Nothing here is trusted input. A getter that throws or a toJSON that throws
    // must still yield a key, and the marker is per sighting, so an action the
    // gate cannot read never confirms another one — or itself.
    return unreadableMarker();
  }
}

function encode(value, depth, seen) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "number") return Number.isFinite(value) ? String(value) : `"${String(value)}"`;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") return JSON.stringify(value);
  if (type === "undefined") return "undefined";
  if (type === "bigint") return `${String(value)}n`;
  if (type === "function") return '"<function>"';
  if (type === "symbol") return '"<symbol>"';
  if (type !== "object") return `"<${type}>"`;
  if (seen.includes(value)) return '"<circular>"';
  if (depth >= MAX_DEPTH) {
    // A bare marker made every payload that differed below this depth collapse to
    // the same key, so a destructive request could be confirmed by a different one.
    // These payloads arrived as JSON in the first place, and JSON has no depth
    // limit, so the marker carries a digest of the whole subtree instead. The catch
    // covers what JSON cannot render — a cycle, a BigInt, a throwing getter — where
    // the marker is shared between unrenderable subtrees by necessity, not design.
    let digest = "unrenderable";
    try {
      digest = createHash("sha256").update(JSON.stringify(value) ?? "null", "utf8").digest("hex").slice(0, 16);
    } catch {
      digest = "unrenderable";
    }
    return `"<deep:${digest}>"`;
  }
  seen.push(value);
  let text;
  if (Array.isArray(value)) {
    text = `[${value.map((item) => encode(item, depth + 1, seen)).join(",")}]`;
  } else {
    const keys = Object.keys(value).sort();
    text = `{${keys.map((key) => {
      const mark = seen.length;
      try {
        return `${JSON.stringify(key)}:${encode(value[key], depth + 1, seen)}`;
      } catch {
        // A throwing getter is unreadable, so it gets a per-sighting marker: two
        // different unreadable payloads must never share one confirm key. The
        // throw must not leave a half-registered ancestor behind either.
        seen.length = mark;
        return `${JSON.stringify(key)}:${unreadableMarker()}`;
      }
    }).join(",")}}`;
  }
  seen.pop();
  return text;
}

/** At least one entry: a gate that can store nothing could never confirm anything. */
function entryLimit(value) {
  const count = Math.trunc(Number(value));
  return Number.isFinite(count) && count > 0 ? count : DEFAULT_MAX_ENTRIES;
}

function windowMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TTL_MS;
}

/**
 * The gate itself: `request(action)` classifies one sighting, `size()` is the live
 * entry count, `reset()` forgets everything.
 *
 * `options.maxEntries` (default 32), `options.ttlMs` (default 120000) and
 * `options.now` (default Date.now, injected by tests) are read once, so a gate's
 * bounds do not move under a request that is already in flight.
 */
function createGate(options) {
  const opts = options && typeof options === "object" ? options : {};
  const maxEntries = entryLimit(opts.maxEntries);
  const ttlMs = windowMs(opts.ttlMs);
  const now = typeof opts.now === "function" ? opts.now : Date.now;

  /** key → the instant it lapses. Map order is insertion order; that order is the eviction order. */
  const entries = new Map();

  const clock = () => {
    try {
      const at = Number(now());
      return Number.isFinite(at) ? at : Date.now();
    } catch {
      // An injected clock that throws must not take the caller down with it.
      return Date.now();
    }
  };

  /** Delete what has lapsed rather than ignoring it, so the store cannot grow forever. */
  const dropExpired = (at) => {
    for (const [key, expiresAt] of entries) {
      if (at >= expiresAt) entries.delete(key);
    }
  };

  /**
   * FIFO, not LRU: overflow evicts the oldest insertion, and confirming a key
   * consumes it rather than refreshing its position. Recency would be the wrong
   * signal here — the key that keeps arriving is the one being repeated, so
   * refreshing it would keep a stale confirmable action alive while the ones
   * nobody is confirming fall out.
   */
  const evictOverflow = () => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      entries.delete(oldest.value);
    }
  };

  /**
   * One sighting of an action.
   * Returns `{ state, key, expiresAt }` where state is `"pending"` for a key this
   * gate has not seen (or has already let lapse), and `"confirmed"` for the second
   * identical request inside the window. A confirmation leaves nothing behind, so
   * its `expiresAt` is null — there is no deadline to report — and the next
   * identical request starts a fresh pending cycle.
   */
  function request(action) {
    const key = canonicalKey(action);
    const at = clock();
    dropExpired(at);
    if (entries.has(key)) {
      entries.delete(key);
      return { state: "confirmed", key, expiresAt: null };
    }
    const expiresAt = at + ttlMs;
    entries.set(key, expiresAt);
    evictOverflow();
    return { state: "pending", key, expiresAt };
  }

  function reset() {
    entries.clear();
  }

  function size() {
    dropExpired(clock());
    return entries.size;
  }

  return { request, reset, size };
}

module.exports = { DEFAULT_MAX_ENTRIES, DEFAULT_TTL_MS, MAX_KEY_CHARS, canonicalKey, createGate };
