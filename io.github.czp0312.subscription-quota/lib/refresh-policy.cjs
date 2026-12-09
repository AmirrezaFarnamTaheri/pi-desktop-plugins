"use strict";

/**
 * Bounded polling-cadence policy.
 *
 * Pure arithmetic over fields the collector already returns (`usedPercent`,
 * `resetsAt`): no timers, no I/O, no network, no dependencies. The clock and
 * the random source are injected so callers and tests stay deterministic.
 *
 * Idea ported from `SwitchAI-Account-Manager`'s `auto_refresh.rs` (MIT, © that
 * project's authors). Only the scheduling arithmetic was re-implemented here in
 * JavaScript from its described behaviour; no code was copied. None of that
 * project's client-impersonation, header-spoofing or region-related logic is
 * reproduced, needed or reachable from this module — it only looks at numbers
 * the quota collector already produced.
 *
 * Rules for `nextDelayMs`, in order:
 *   1. a window at/over `exhaustedThreshold` sleeps until that window's
 *      `resetsAt` plus `resetGraceMs`; a missing or already-past `resetsAt`
 *      falls back to the base interval;
 *   2. a window at/over `lowRemainingThreshold`, or a reset within
 *      `resetSoonMs`, uses the short interval (never slower than the base);
 *   3. otherwise the base interval;
 *   4. an account marked `active: false` multiplies the chosen interval by
 *      `idleMultiplier`, with `idleFloorMs` as a floor.
 *
 * Defaults (all overridable through `options`):
 *   baseIntervalMs 15 min · shortIntervalMs 5 min · exhaustedThreshold 99.5
 *   lowRemainingThreshold 85 · resetSoonMs 30 min · resetGraceMs 60 s
 *   idleMultiplier 4 · idleFloorMs 60 min · jitterRatio ±10 % · minDelayMs 30 s
 *   baseBackoffMs 60 s · maxBackoffExponent 6 · maxBackoffMs 6 h
 *   minRetryAfterMs 5 s · maxAgeMs 1 h · futureSkewMs 60 s
 *
 * Reasons returned by `nextDelayMs`: `exhausted-until-reset`,
 * `exhausted-no-reset`, `low-remaining`, `reset-soon`, `base`; an idle account
 * appends `+idle` (for example `base+idle`).
 *
 * Nothing in this module throws. Hostile input degrades to a documented
 * fallback instead of leaking `NaN` into a delay:
 *   - a non-object account, or missing/non-array `windows`, is treated as an
 *     account with no usable windows, which yields the base interval;
 *   - a non-numeric `usedPercent` makes that window invisible to the rules;
 *   - an unparseable `resetsAt` counts as "no reset time";
 *   - an unusable clock falls back to the wall clock so delays stay finite;
 *   - bad `options` values are ignored in favour of the default above;
 *   - a `random` that throws or returns junk is read as 0.5 (no jitter shift).
 */

const DEFAULTS = Object.freeze({
  baseIntervalMs: 900_000,
  shortIntervalMs: 300_000,
  exhaustedThreshold: 99.5,
  lowRemainingThreshold: 85,
  resetSoonMs: 1_800_000,
  resetGraceMs: 60_000,
  idleMultiplier: 4,
  idleFloorMs: 3_600_000,
  jitterRatio: 0.1,
  minDelayMs: 30_000,
  baseBackoffMs: 60_000,
  maxBackoffExponent: 6,
  maxBackoffMs: 21_600_000,
  minRetryAfterMs: 5_000,
  maxRetryAfterMs: 7 * 24 * 3_600_000,
  maxAgeMs: 3_600_000,
  futureSkewMs: 60_000,
});

function numberOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Epoch seconds below 1e12 (the collector's convention), epoch ms above it. */
function parseDate(value) {
  const numeric = numberOrNull(value);
  if (numeric !== null) return numeric > 1e12 ? numeric : numeric * 1000;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function resolveOptions(options) {
  const given = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const cfg = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const candidate = numberOrNull(given[key]);
    if (candidate !== null) cfg[key] = candidate;
  }
  return cfg;
}

function usableWindows(windows) {
  if (!Array.isArray(windows)) return [];
  const out = [];
  for (const window of windows) {
    if (window && typeof window === "object") out.push(window);
  }
  return out;
}

function usedPercentOf(window) {
  return numberOrNull(window.usedPercent);
}

function earliestFutureReset(windows, nowMs) {
  let earliest = null;
  for (const window of windows) {
    const reset = parseDate(window.resetsAt);
    if (reset === null || reset <= nowMs) continue;
    if (earliest === null || reset < earliest) earliest = reset;
  }
  return earliest;
}

function sampleRandom(random) {
  try {
    const value = numberOrNull(random());
    // 0.5 means "no shift", which keeps the delay finite if `random` misbehaves.
    return value === null ? 0.5 : clamp(value, 0, 1);
  } catch {
    return 0.5;
  }
}

function applyJitter(ms, cfg, random) {
  const centred = sampleRandom(random) * 2 - 1;
  const scale = 1 + centred * Math.max(0, cfg.jitterRatio);
  const jittered = Number.isFinite(ms) ? ms * scale : cfg.baseIntervalMs;
  return Math.max(Math.max(0, cfg.minDelayMs), Math.round(jittered));
}

/**
 * @param {{ windows?: Array, active?: boolean }} account  `active` defaults to true.
 * @param {number|string} now  injected clock in epoch ms.
 * @param {object} [options]  threshold/interval overrides plus an optional `random`.
 * @returns {{ delayMs: number, reason: string }} always finite, never NaN.
 */
function nextDelayMs(account, now, options) {
  const cfg = resolveOptions(options);
  const random = options && typeof options.random === "function" ? options.random : Math.random;
  const nowMs = parseDate(now) ?? Date.now();
  const isAccount = account && typeof account === "object" && !Array.isArray(account);
  const windows = usableWindows(isAccount ? account.windows : null);
  const active = isAccount ? account.active !== false : true;

  let chosen = null;

  // Rule 1: exhausted — wait for the reset instead of polling.
  const exhausted = windows.filter((window) => {
    const used = usedPercentOf(window);
    return used !== null && used >= cfg.exhaustedThreshold;
  });
  if (exhausted.length) {
    const reset = earliestFutureReset(exhausted, nowMs);
    chosen = reset === null
      ? { ms: cfg.baseIntervalMs, reason: "exhausted-no-reset" }
      : { ms: reset - nowMs + cfg.resetGraceMs, reason: "exhausted-until-reset" };
  }

  // Rule 2: nearly exhausted, or the reset is close — poll at the short interval.
  if (!chosen) {
    const nearlyExhausted = windows.some((window) => {
      const used = usedPercentOf(window);
      return used !== null && used >= cfg.lowRemainingThreshold;
    });
    const resetSoon = !nearlyExhausted && windows.some((window) => {
      const reset = parseDate(window.resetsAt);
      return reset !== null && reset > nowMs && reset - nowMs <= cfg.resetSoonMs;
    });
    // A short interval slower than the configured cadence would be a regression,
    // so it is capped by the base interval.
    const shortMs = Math.min(Math.max(0, cfg.shortIntervalMs), Math.max(0, cfg.baseIntervalMs));
    if (nearlyExhausted) chosen = { ms: shortMs, reason: "low-remaining" };
    else if (resetSoon) chosen = { ms: shortMs, reason: "reset-soon" };
  }

  // Rule 3: nothing is urgent.
  if (!chosen) chosen = { ms: Math.max(0, cfg.baseIntervalMs), reason: "base" };

  // A known reset is an absolute deadline, not a polling cadence.
  if (chosen.reason === "exhausted-until-reset") {
    return { delayMs: Math.max(0, chosen.ms), reason: chosen.reason };
  }

  // Rule 4: an idle account is polled less often, but never less than the floor.
  if (!active) {
    const multiplier = Math.max(1, cfg.idleMultiplier);
    chosen = {
      ms: Math.max(chosen.ms * multiplier, Math.max(0, cfg.idleFloorMs)),
      reason: `${chosen.reason}+idle`,
    };
  }

  return { delayMs: applyJitter(chosen.ms, cfg, random), reason: chosen.reason };
}

/**
 * Retry delay after a failed poll. A `Retry-After` value (minimum 5 s) outranks
 * the exponential; otherwise `baseMs · 2^min(failures, 6)`. Only exponential backoff is capped by
 * `maxBackoffMs`; explicit server hints have a separate seven-day safety ceiling. No jitter.
 *
 * @param {number} failures  consecutive failures; junk counts as 0.
 * @param {number} [baseMs]  first-step delay; defaults to 60 s.
 * @param {number|null} [retryAfterMs]  server hint, if any.
 * @param {object} [options]
 * @returns {number} finite delay in ms.
 */
function backoffDelayMs(failures, baseMs, retryAfterMs, options) {
  const cfg = resolveOptions(options);
  const maxBackoffMs = Math.max(0, cfg.maxBackoffMs);
  const retryAfter = numberOrNull(retryAfterMs);
  if (retryAfter !== null && retryAfter >= 0) {
    // Independent safety ceiling for hostile or accidentally oversized server hints.
    const ceiling = Math.max(5_000, Math.min(DEFAULTS.maxRetryAfterMs, cfg.maxRetryAfterMs));
    return Math.min(ceiling, Math.max(retryAfter, Math.max(0, cfg.minRetryAfterMs)));
  }
  const base = numberOrNull(baseMs) ?? cfg.baseBackoffMs;
  const exponent = Math.floor(clamp(numberOrNull(failures) ?? 0, 0, Math.max(0, cfg.maxBackoffExponent)));
  return Math.min(maxBackoffMs, Math.max(0, base) * 2 ** exponent);
}

/**
 * Whether a collected quota snapshot may still be trusted.
 *
 * `fetchedAt` (or a snapshot's `generatedAt`) older than `maxAgeMs` is stale;
 * more than `futureSkewMs` into the future is a broken clock; and a window that
 * reset after the data was fetched makes the numbers obsolete. A quota without
 * a parseable timestamp cannot be proven fresh, so it is rejected.
 *
 * @param {{ fetchedAt?: number|string, generatedAt?: number|string, windows?: Array }} quota
 * @param {number|string} now
 * @param {object} [options]
 * @returns {boolean}
 */
function isFresh(quota, now, options) {
  const cfg = resolveOptions(options);
  const nowMs = parseDate(now) ?? Date.now();
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return false;
  const fetchedAt = parseDate(quota.fetchedAt ?? quota.generatedAt);
  if (fetchedAt === null) return false;
  const age = nowMs - fetchedAt;
  if (age > Math.max(0, cfg.maxAgeMs)) return false;
  if (age < -Math.max(0, cfg.futureSkewMs)) return false;
  for (const window of usableWindows(quota.windows)) {
    const reset = parseDate(window.resetsAt);
    if (reset === null) continue;
    // The window reset between collection and now: the percentages are stale.
    if (reset <= nowMs && reset > fetchedAt) return false;
  }
  return true;
}

/**
 * The smallest remaining percentage across the windows (not the first window's).
 * Explicit `remainingPercent` is only used for a window whose `usedPercent` is
 * missing. Values are clamped to 0..100; windows with no usable number are
 * ignored. Returns `null` when nothing usable is present.
 */
function remainingPercent(windows) {
  let minimum = null;
  for (const window of usableWindows(windows)) {
    let remaining = null;
    const used = usedPercentOf(window);
    if (used !== null) remaining = 100 - used;
    else remaining = numberOrNull(window.remainingPercent);
    if (remaining === null || !Number.isFinite(remaining)) continue;
    const clamped = clamp(remaining, 0, 100);
    if (minimum === null || clamped < minimum) minimum = clamped;
  }
  return minimum;
}

module.exports = {
  DEFAULTS,
  nextDelayMs,
  backoffDelayMs,
  isFresh,
  remainingPercent,
};
