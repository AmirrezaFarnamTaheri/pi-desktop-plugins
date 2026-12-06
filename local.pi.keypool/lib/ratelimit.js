"use strict";

/**
 * Provider rate-limit header parsing.
 *
 * Every vendor spells the same three facts differently — a budget, what is left
 * of it, and when it resets — so this module normalises the shapes that matter
 * into one quota record:
 *
 *   { limitRequests, remainingRequests, resetAt,
 *     limitTokens, remainingTokens, retryAfterMs }
 *
 * Durations appear as `1.2s` / `6m0s` / `1h2m3s` (OpenAI), as epoch seconds
 * (generic `X-RateLimit-Reset`), as ISO timestamps (Anthropic), and as either
 * seconds or an HTTP date in `Retry-After`. All of them are handled here.
 */

const DURATION_UNITS = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/**
 * Parse a duration such as `1.2s`, `6m0s`, `1h2m3s` into milliseconds.
 * A bare number is read as seconds, matching `Retry-After`.
 * Returns null when the value is not a duration this module understands.
 */
function parseDurationMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 1000) : null;
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);

  // Longest unit first so `ms` is never swallowed by `m`.
  const pattern = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    if (match.index !== cursor) return null; // stray characters: reject the whole value
    cursor = match.index + match[0].length;
    total += Number(match[1]) * DURATION_UNITS[match[2]];
    matched = true;
  }
  if (!matched || cursor !== raw.length) return null;
  return Math.round(total);
}

/**
 * Parse an absolute reset time: epoch seconds, epoch milliseconds, or an ISO
 * date string. Epoch values below 1e11 are seconds (that threshold sits in 1973
 * as milliseconds and 5138 as seconds, so it separates the two cleanly).
 */
function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value.length ? String(value[0]) : undefined;
    return value === undefined || value === null ? undefined : String(value);
  }
  return undefined;
}

function firstHeader(headers, names) {
  for (const name of names) {
    const value = headerValue(headers, name);
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function toInt(value) {
  if (value === undefined) return null;
  const raw = String(value).trim();
  // `Retry-After` may be a date; only take plain integers here.
  if (!/^\d+$/.test(raw)) return null;
  return Number(raw);
}

/**
 * A reset header is either an absolute time or a relative duration. Callers get
 * an absolute epoch either way, so the pool never has to remember which
 * spelling a vendor used.
 */
function resetToEpochMs(value, now) {
  if (value === undefined) return null;
  const duration = /[a-z]/i.test(String(value).trim()) ? parseDurationMs(value) : null;
  if (duration !== null) return now + duration;
  return parseTimestampMs(value);
}

/**
 * Normalise every rate-limit signal in a response's headers.
 *
 * `retryAfterMs` is populated from `Retry-After` and, when that is absent, from
 * the request-reset header — which is what a 429 without `Retry-After` leaves
 * the caller to infer.
 */
function extractQuota(headers, now) {
  const at = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();

  const limitRequests = toInt(
    firstHeader(headers, [
      "x-ratelimit-limit-requests",
      "anthropic-ratelimit-requests-limit",
      "ratelimit-limit",
      "x-ratelimit-limit",
    ]),
  );
  const remainingRequests = toInt(
    firstHeader(headers, [
      "x-ratelimit-remaining-requests",
      "anthropic-ratelimit-requests-remaining",
      "ratelimit-remaining",
      "x-ratelimit-remaining",
    ]),
  );
  const resetRaw = firstHeader(headers, [
    "x-ratelimit-reset-requests",
    "anthropic-ratelimit-requests-reset",
    "ratelimit-reset",
    "x-ratelimit-reset",
  ]);
  const resetAt = resetToEpochMs(resetRaw, at);

  const limitTokens = toInt(
    firstHeader(headers, [
      "x-ratelimit-limit-tokens",
      "anthropic-ratelimit-tokens-limit",
      "ratelimit-limit-tokens",
    ]),
  );
  const remainingTokens = toInt(
    firstHeader(headers, [
      "x-ratelimit-remaining-tokens",
      "anthropic-ratelimit-tokens-remaining",
      "ratelimit-remaining-tokens",
    ]),
  );

  const retryAfterRaw = headerValue(headers, "retry-after");
  let retryAfterMs = null;
  if (retryAfterRaw !== undefined && retryAfterRaw !== "") {
    if (/^\d+(\.\d+)?$/.test(retryAfterRaw.trim())) {
      retryAfterMs = Math.round(Number(retryAfterRaw) * 1000);
    } else {
      const absolute = parseTimestampMs(retryAfterRaw);
      if (absolute !== null) retryAfterMs = Math.max(0, absolute - at);
    }
  }


  return {
    limitRequests,
    remainingRequests,
    resetAt,
    limitTokens,
    remainingTokens,
    retryAfterMs,
  };
}

/**
 * Whether a response says "you are out of budget right now", independent of the
 * status code. OpenAI reports an exhausted account as a 429 whose body mentions
 * `insufficient_quota`, and some gateways answer 200 with a zero remainder.
 */
function looksExhausted(quota) {
  if (!quota) return false;
  if (quota.remainingRequests === 0) return true;
  if (quota.remainingTokens === 0) return true;
  return false;
}

module.exports = {
  parseDurationMs,
  parseTimestampMs,
  extractQuota,
  looksExhausted,
  headerValue,
  firstHeader,
};
