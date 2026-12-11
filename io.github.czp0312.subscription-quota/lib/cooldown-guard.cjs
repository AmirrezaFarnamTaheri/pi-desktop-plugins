"use strict";

/**
 * The parts of request throttling that the quota collectors (`main.js`) and the
 * OAuth token endpoint (`lib/oauth.js`) must agree on: how a request is
 * identified without ever storing its credential, how a `Retry-After` header
 * becomes a deadline, and how large a response body may be.
 */

const crypto = require("node:crypto");

/** A bounded allowance for a JSON quota or token response. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Identity of a request for cooldown bookkeeping. Only a digest is kept, so the
 * same code can persist a cooldown for a request that carries a bearer token.
 */
function requestDigest(request) {
  const headers = Object.entries(request.headers || {})
    .map(([key, value]) => [key.toLowerCase(), String(value)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([request.url, request.method, headers, request.body ?? null]))
    .digest("hex");
}

/** A `Retry-After` header in delta-seconds or HTTP-date form, as milliseconds. */
function retryAfterMs(headers, now) {
  const item = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === "retry-after");
  const value = item && String(item[1]).trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? Math.min(ms, Number.MAX_SAFE_INTEGER - now) : null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, time - now) : null;
}

module.exports = { MAX_RESPONSE_BYTES, requestDigest, retryAfterMs };
