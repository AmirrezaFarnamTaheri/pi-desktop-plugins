"use strict";

/**
 * Key health probes.
 *
 * The host owns the inference request, so this plugin never sees the status code
 * of a real completion. What it can see is the answer to its own cheap
 * authenticated request — `GET /models` on the provider's own endpoint — which
 * is enough to learn three things per key: whether the credential is accepted,
 * whether the account is throttled right now, and what the rate-limit headers
 * say is left.
 *
 * Every credential travels in a request header, never in the query string: the
 * host audits outbound URLs, and a key in a URL would end up in that log.
 */

const { extractQuota } = require("./ratelimit");

const PROBE_TIMEOUT_MS = 15_000;
const ANTHROPIC_VERSION = "2023-06-01";

function trimBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

/**
 * Build the probe request for one key. Pure: no network, no clock — which is
 * what the unit tests assert against.
 */
function buildProbeRequest(preset, secret) {
  const key = String(secret || "");
  if (!key) throw new Error("A probe needs a key.");
  const base = trimBaseUrl(preset && preset.baseUrl);
  if (!base) throw new Error("This provider has no base URL to probe.");
  const probePath = (preset && preset.probePath) || "/models";
  const url = `${base}${probePath.startsWith("/") ? "" : "/"}${probePath}`;
  const headers = { accept: "application/json" };

  switch (preset && preset.apiStyle) {
    case "anthropic_messages":
      headers["x-api-key"] = key;
      headers["anthropic-version"] = ANTHROPIC_VERSION;
      break;
    case "google_generative_ai":
      // Header, not `?key=`: the host records outbound URLs in its audit log.
      headers["x-goog-api-key"] = key;
      break;
    default:
      headers.authorization = `Bearer ${key}`;
      break;
  }

  return { url, method: "GET", headers, timeoutMs: PROBE_TIMEOUT_MS, redirect: "error" };
}

/**
 * `insufficient_quota` on a 429 means "this key is out of credit", not "slow
 * down": the first needs a long bench, the second a short one. The status code
 * cannot express that, so the result is remapped to 402.
 */
function looksOutOfCredit(status, body) {
  if (Number(status) !== 429) return false;
  const text = typeof body === "string" ? body.toLowerCase() : "";
  return text.includes("insufficient_quota") || text.includes("quota exhausted") || text.includes("billing");
}

function describeStatus(status) {
  const code = Number(status);
  if (code === 401) return "The provider rejected this key (401).";
  if (code === 402) return "This key looks out of credit (402).";
  if (code === 403) return "This key is not allowed to list models (403).";
  if (code === 404) return "The probe endpoint was not found (404).";
  if (code === 429) return "The provider is rate limiting this key (429).";
  if (code >= 500) return `The provider returned ${code}.`;
  return `Unexpected response ${code}.`;
}

/**
 * Probe one key.
 *
 * `fetch` is the host's `pi.net.fetch`, injected so this module stays testable
 * and so the plugin never reaches for a global network client of its own.
 */
async function probeKey({ preset, secret, fetch, now } = {}) {
  if (typeof fetch !== "function") {
    return { ok: false, status: 0, message: "This build does not expose net.fetch." };
  }
  let request;
  try {
    request = buildProbeRequest(preset, secret);
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) };
  }

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 0, message: `Request failed: ${message}` };
  }

  const status = Number(response && response.status);
  const headers = (response && response.headers) || {};
  // The host's `net.fetch` bridge buffers the reply into `bodyText`; there is no
  // `body`. Reading the wrong field yields "" and makes every `insufficient_quota`
  // 429 look like an ordinary rate limit, which is the difference between an hour
  // off and a minute off. `body` is kept as a fallback for an injected fetch.
  const body =
    response && typeof response.bodyText === "string"
      ? response.bodyText
      : response && typeof response.body === "string"
        ? response.body
        : "";
  const quota = extractQuota(headers, now);

  if (Number.isFinite(status) && status >= 200 && status < 300) {
    return { ok: true, status, headers, quota, retryAfterMs: quota.retryAfterMs, message: "OK" };
  }

  const outOfCredit = looksOutOfCredit(status, body);
  return {
    ok: false,
    status: outOfCredit ? 402 : Number.isFinite(status) ? status : 0,
    headers,
    quota,
    retryAfterMs: quota.retryAfterMs,
    message: outOfCredit
      ? "This key looks out of credit (insufficient_quota)."
      : Number.isFinite(status)
        ? describeStatus(status)
        : "No response received.",
  };
}

module.exports = { probeKey, buildProbeRequest, trimBaseUrl, looksOutOfCredit, PROBE_TIMEOUT_MS };
