"use strict";

/**
 * Model lists for one pool provider.
 *
 * PI-Desktop shows a provider this plugin declares as a vendor account it cannot
 * edit — no endpoint, no model list, no refresh — so the model picker never
 * offers anything but the ids baked into `manifest.json`. This module is the
 * plugin's own answer: one cheap authenticated `GET {baseUrl}{probePath}` using
 * a key the pool already holds, normalised into the ids the operator can tick.
 *
 * There is no network client here. `fetch` is injected (`pi.net.fetch` in the
 * plugin, a fixture in the tests) exactly like `lib/probe.js`, and the request is
 * `probe.buildProbeRequest`, so the credential rules cannot drift apart between
 * the health probe and the model list: a Bearer token in `authorization`, the key
 * in `x-api-key` for Anthropic, in `x-goog-api-key` for Google — never in the
 * query string, because the host audits outbound URLs.
 */

const probe = require("./probe");

/** How many ids one upstream answer keeps: a vendor may publish hundreds. */
const MAX_UPSTREAM_MODELS = 200;
/** `MAX_PLUGIN_PROVIDER_MODELS` in the host's manifest validator. */
const MAX_SELECTION_MODELS = 64;
/** The host's own limit for one model id. */
const MAX_MODEL_ID_LENGTH = 256;

/** A model id as text, or "" when the value cannot be one. */
function asId(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * The ids in one list of entries, which different vendors shape differently:
 * `"gpt-4o"`, `{ id }`, or `{ name }` (Google and several gateways).
 */
function collectIds(list) {
  const ids = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const candidate = item && typeof item === "object" && !Array.isArray(item) ? asId(item.id) || asId(item.name) : asId(item);
    if (!candidate || candidate.length > MAX_MODEL_ID_LENGTH || seen.has(candidate)) continue;
    seen.add(candidate);
    ids.push(candidate);
  }
  return ids;
}

/**
 * Normalise a `/models` answer into sorted, deduplicated ids.
 *
 * Accepts `{data:[{id}]}`, `{models:[{id|name}]}` and `{data:[string]}` — the
 * three shapes actually served in the wild — and their mixtures. Anything else
 * (an object where a list belongs, an unparseable body, an empty document) is an
 * empty list, which the caller reports as "no model ids" rather than as success.
 */
function normalizeUpstreamModels(body) {
  let document = body;
  if (typeof document === "string") {
    const text = document.trim();
    if (!text) return [];
    try {
      document = JSON.parse(text);
    } catch {
      return [];
    }
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) return [];

  const ids = [];
  const seen = new Set();
  // `data` and `models` both carry ids; union them rather than pick one, then
  // bound the list so one provider cannot fill the host's picker.
  for (const id of [...collectIds(document.data), ...collectIds(document.models)]) {
    if (seen.has(id) || ids.length >= MAX_UPSTREAM_MODELS) continue;
    seen.add(id);
    ids.push(id);
  }
  // Ordered, so two refreshes of the same provider cannot disagree on the list
  // the operator sees (or on whether it changed).
  return ids.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * A selection as the host accepts it, or the reason it cannot be one.
 *
 * Strict on purpose: this is what gets written to disk and published in the
 * manifest a restart reads, so a bad entry is refused up front instead of being
 * silently trimmed into something the operator did not ask for.
 */
function parseSelection(values) {
  if (!Array.isArray(values)) return { ids: [], problem: "models must be a list of model ids" };
  const ids = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== "string") return { ids: [], problem: "every model id must be a string" };
    const id = value.trim();
    if (!id) return { ids: [], problem: "a model id cannot be empty" };
    if (id.length > MAX_MODEL_ID_LENGTH) {
      return { ids: [], problem: `a model id is limited to ${MAX_MODEL_ID_LENGTH} characters` };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > MAX_SELECTION_MODELS) {
      return { ids: [], problem: `at most ${MAX_SELECTION_MODELS} models can be declared for one provider` };
    }
  }
  if (ids.length === 0) return { ids: [], problem: "pick at least one model for this provider" };
  return { ids, problem: null };
}

/** The models a provider currently declares, as ids. */
function declaredModelIds(preset) {
  const models = Array.isArray(preset && preset.models) ? preset.models : [];
  const ids = [];
  const seen = new Set();
  for (const model of models) {
    const id = asId(typeof model === "string" ? model : model && model.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Ask the provider for its model list with one pooled key.
 *
 * @returns {Promise<{ok: boolean, code: string|null, status: number, models: string[], message: string}>}
 *   `code` is machine-readable and is what the panel needs to decide whether the
 *   answer is a refusal (`no_base_url`, `no_key`) or something it can fall back
 *   from (`http_error`, `network`, `empty`, `no_net_fetch`).
 */
async function fetchModels({ preset, secret, fetch } = {}) {
  const label = String((preset && preset.name) || (preset && preset.id) || "This provider");
  if (!probe.trimBaseUrl(preset && preset.baseUrl)) {
    return {
      ok: false,
      code: "no_base_url",
      status: 0,
      models: [],
      message: `${label} has no base URL, so there is no endpoint to read a model list from.`,
    };
  }
  if (typeof fetch !== "function") {
    return {
      ok: false,
      code: "no_net_fetch",
      status: 0,
      models: [],
      message: "This build does not expose net.fetch, so the provider's model list cannot be read.",
    };
  }

  let request;
  try {
    request = probe.buildProbeRequest(preset, secret);
  } catch (error) {
    return { ok: false, code: "no_key", status: 0, models: [], message: errorMessage(error) };
  }

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    return {
      ok: false,
      code: "network",
      status: 0,
      models: [],
      message: `Could not reach ${request.url}: ${errorMessage(error)}`,
    };
  }

  const status = Number(response && response.status);
  // The host's `net.fetch` bridge buffers the reply into `bodyText`; `body` is
  // kept for an injected fetch, the same fallback `lib/probe.js` uses.
  const body =
    response && typeof response.bodyText === "string"
      ? response.bodyText
      : response && typeof response.body === "string"
        ? response.body
        : "";

  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    return {
      ok: false,
      code: "http_error",
      status: Number.isFinite(status) ? status : 0,
      models: [],
      message: `Could not read ${request.url} (HTTP ${Number.isFinite(status) ? status : "no response"}).`,
    };
  }

  const models = normalizeUpstreamModels(body);
  if (models.length === 0) {
    return {
      ok: false,
      code: "empty",
      status,
      models: [],
      // Not a success: an answered request that lists nothing is what a proxy
      // page or an error document looks like, and an empty picker would hide it.
      message: `${request.url} answered ${status} but the body listed no model ids.`,
    };
  }

  return { ok: true, code: null, status, models, message: `Read ${models.length} model(s) from ${request.url}.` };
}

module.exports = {
  MAX_UPSTREAM_MODELS,
  MAX_SELECTION_MODELS,
  MAX_MODEL_ID_LENGTH,
  normalizeUpstreamModels,
  parseSelection,
  declaredModelIds,
  fetchModels,
};
