"use strict";

/**
 * When an account that hit a limit is usable again, taken from the failure the worker reported.
 *
 * Provider rate-limit parsing is not this plugin's concern: the key pool
 * (`local.pi.keypool/lib/ratelimit.js`) already owns it and turns `Retry-After`, `x-ratelimit-reset` and
 * the OpenAI/Anthropic duration spellings into milliseconds. This plugin never sees response headers,
 * only the failure text the host hands on, so it reads that text with the key pool's parsers. The
 * dependency is optional and read-only: without the key pool the flat cooldown stands.
 */

const path = require("node:path");

/** A limit with no stated reset keeps the account out of new launches for this long. */
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

/** A stated reset must not park an account below a minute or beyond a day. */
const MIN_COOLDOWN_MS = 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** `retry-after: 120`, `try again in 2m0s`, `resets at 2026-01-01T00:00:00Z`, `reset in 30`. */
const HINT = /(?:retry[-_ ]?after|try again in|resets?\s+(?:at|in))\s*[:=]?\s*["']?([0-9][0-9A-Za-z.:+T-]*)/i;

let cached;

/** The key pool's parsers, or null when that plugin is not installed here. */
function keypoolParsers() {
  if (cached !== undefined) return cached;
  cached = null;
  const module = path.join(__dirname, "..", "..", "local.pi.keypool", "lib", "ratelimit.js");
  try {
    const parsers = require(module);
    if (typeof parsers.parseDurationMs === "function" && typeof parsers.parseTimestampMs === "function") cached = parsers;
  } catch {
    // not installed: the flat cooldown is all this plugin can claim
  }
  return cached;
}

/**
 * The epoch ms a failure text names as its reset, or null when it names none (or the key pool is absent).
 * A duration counts from now, an absolute time stands as it is.
 */
function resetAtMs(text, nowMs = Date.now()) {
  const parsers = keypoolParsers();
  if (!parsers) return null;
  const m = HINT.exec(String(text ?? ""));
  if (!m) return null;
  const value = m[1].replace(/[.,;:]+$/, "");
  const duration = parsers.parseDurationMs(value);
  let until = duration !== null && duration > 0 ? nowMs + duration : parsers.parseTimestampMs(value);
  if (until === null || !Number.isFinite(until)) return null;
  return Math.min(Math.max(until, nowMs + MIN_COOLDOWN_MS), nowMs + MAX_COOLDOWN_MS);
}

module.exports = { resetAtMs, keypoolParsers, DEFAULT_COOLDOWN_MS };
