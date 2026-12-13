"use strict";

/**
 * Catalogue sync.
 *
 * The pool must cover whatever providers you actually configured — including the
 * custom ones you added by hand (a base URL you typed, no vendor identity). The
 * plugin API cannot see those: `models.list` returns `{providerId, modelId}`
 * with no endpoint. So the source of truth is the app's own provider table:
 *
 *   ~/.pi-desktop/pi.sqlite → providers(id, name, vendor_key, api_style,
 *                                       base_url, enabled, owner_plugin_id,
 *                                       config_json)
 *
 * It is opened **read-only**, one SELECT, and only the columns this module needs:
 * no secrets (`secret_ref` is never read), no other table, no writes.
 *
 * Rows owned by this plugin are skipped — they are the pool's own providers, and
 * feeding them back in would make the catalogue grow on every sync.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");

const OWNER_PLUGIN_ID = "local.pi.keypool";
const MAX_SYNCED_MODELS = 8;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;
const MAX_NAME_LENGTH = 60;


/**
 * Why a base URL may not be published, or null when it may.
 *
 * A row's `base_url` ends up in `manifest.json` verbatim — a file that ships with
 * the plugin and that anyone can read. `https://user:token@host/v1` therefore
 * publishes its credential with the plugin, and it would also make the probe
 * authenticate twice. The authority is checked directly as well as through `URL`:
 * `https://@host/` parses to an empty userinfo, but the `@` still means somebody
 * meant to put something there.
 */
function baseUrlProblem(url) {
  const raw = String(url ?? "").trim();
  const authority = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0];
  if (authority.includes("@")) return "base URL contains credentials";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "base URL is not a URL";
  }
  if (parsed.username || parsed.password) return "base URL contains credentials";
  if (!parsed.hostname) return "base URL has no host";
  if (raw.includes("?") || raw.includes("#")) return "base URL cannot include a query or fragment";
  return null;
}

/** Schemes and hosts are case-insensitive; paths are not. */
function normalizeBaseUrl(url) {
  return String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i, authority => authority.toLowerCase());
}

/**
 * A stable pool id for an app provider.
 *
 * Derived from the app's provider id, not from its name: renaming a provider in
 * Settings must not orphan the keys you already put in its pool. `p_` + the
 * id with non-alphanumerics stripped is deterministic and fits the host's
 * `[a-zA-Z][a-zA-Z0-9_-]{0,63}` rule.
 */
function poolIdForRow(row) {
  const flat = String((row && row.id) || "").replace(/[^a-zA-Z0-9]/g, "");
  if (!flat) return null;
  const id = `p_${flat}`.slice(0, 63);
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) ? id : null;
}

/** The app stores models as persisted bindings; keep the ones the host can use. */
function modelsForRow(row) {
  let parsed;
  try {
    parsed = JSON.parse(String((row && row.config_json) || "{}"));
  } catch {
    return [];
  }
  const models = Array.isArray(parsed && parsed.models) ? parsed.models : [];
  const out = [];
  const seen = new Set();
  for (const model of models) {
    const id = typeof model === "string"
      ? model.trim()
      : model && typeof model === "object" && !Array.isArray(model) && typeof model.id === "string"
        ? model.id.trim()
        : "";
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    const contextWindow = Number(model && model.contextWindow);
    const maxTokens = Number(model && model.maxTokens);
    out.push({
      id,
      contextWindow: Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW,
      maxTokens: Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS,
    });
    if (out.length >= MAX_SYNCED_MODELS) break;
  }
  return out;
}

/**
 * Turn one app provider row into a pool catalogue entry, or null when the row
 * cannot back a pool (no endpoint, disabled, owned by a plugin, no models).
 */
function entryFromRow(row) {
  if (!row) return null;
  if (row.enabled === 0 || row.enabled === false) return null;
  if (row.owner_plugin_id) return null;
  const baseUrl = String(row.base_url || "").trim();
  if (!/^https?:\/\//i.test(baseUrl)) return null;
  if (baseUrlProblem(baseUrl)) return null;
  const id = poolIdForRow(row);
  if (!id) return null;
  const models = modelsForRow(row);
  if (models.length === 0) return null;

  const label = (typeof row.name === "string" ? row.name.trim() : "") || id;
  const name = `${label.slice(0, MAX_NAME_LENGTH)} key pool`;

  return {
    id,
    name,
    vendorKey: String(row.vendor_key || "custom").trim() || "custom",
    baseUrl,
    apiStyle: String(row.api_style || "chat_completions").trim() || "chat_completions",
    category: "Key Pool",
    probePath: "/models",
    models,
    // Provenance, so the panel can say where this entry came from.
    origin: "app",
    appProviderId: String(row.id || ""),
    // Presence only: whether the app already holds a key for this provider. The
    // key itself lives in the app's secret store and is never read here.
    appHasKey: Boolean(Number(row.has_secret)),
  };
}

/**
 * Which pool providers the host currently holds a credential for.
 *
 * A plugin provider row keeps its OAuth credential in `secret_ref`, so presence —
 * never the value, which is never read — is the whole test. Row ids are
 * `plugin:<pluginId>:<contributionId>`, and the contribution id is the pool id.
 *
 * This is what decides whether the card can serve a request at all: keys in the
 * pool are not enough, the host needs a credential of its own to refresh.
 *
 * @returns {Set<string>} pool ids that are connected
 */
function connectedPoolIds(rows, ownerPluginId = OWNER_PLUGIN_ID) {
  const ids = new Set();
  const head = `plugin:${ownerPluginId}:`;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.owner_plugin_id !== ownerPluginId) continue;
    if (Number(row.has_secret) !== 1) continue;
    const id = String(row.id || "");
    if (!id.startsWith(head)) continue;
    const contribution = id.slice(head.length);
    if (!contribution) continue;
    ids.add(contribution);
  }
  return ids;
}

/**
 * Read the app's provider table. Any failure (no file, no `node:sqlite`, a lock,
 * a schema change) yields an empty list: sync is a convenience, never a reason
 * for the plugin to fail.
 */
function readAppProviders(dbPath) {
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return { rows: [], error: "provider database not found" };
    // Loaded lazily so a build without node:sqlite still runs everything else.

    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, name, vendor_key, api_style, enabled, owner_plugin_id, config_json, base_url,
                  updated_at,
                  (CASE WHEN secret_ref IS NULL OR secret_ref = '' THEN 0 ELSE 1 END) AS has_secret
             FROM providers`,
        )
        .all();
      return { rows, error: null };
    } finally {
      try {
        db.close();
      } catch {
        /* nothing to close */
      }
    }
  } catch (error) {
    return { rows: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** How many models one provider declaration may carry after the merge. */
const MAX_MERGED_MODELS = 64;

/** Union of two model lists, `primary` first, ids deduplicated and bounded. */
function mergeModels(primary, secondary) {
  const out = [];
  const seen = new Set();
  const sources = [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(secondary) ? secondary : [])];
  for (const model of sources) {
    const id = typeof model === "string"
      ? model.trim()
      : model && typeof model === "object" && !Array.isArray(model) && typeof model.id === "string"
        ? model.id.trim()
        : "";
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof model === "string" ? { id } : { ...model });
    if (out.length >= MAX_MERGED_MODELS) break;
  }
  return out;
}

/**
 * Merge the curated catalogue with the synced entries.
 *
 * A synced entry wins over a curated one with the same endpoint — it carries the
 * app's real base URL, style and model bindings, and two declarations on one
 * endpoint show up as two identical providers in Settings. It wins on everything
 * *except the id*: for a known endpoint the card keeps the curated id.
 *
 * That is the whole point. Keys, the host's provider row and any stored OAuth
 * credential are all keyed by the provider id, so an id that changes when the app
 * gains or loses a provider on that endpoint strands all three: the keys become
 * unreachable, the connected row is refused (the host will not run OAuth for an
 * undeclared provider) and a dead duplicate card is left behind. An endpoint-derived
 * id never moves, whichever side of the app the provider is configured on.
 *
 * Models are unioned, curated ids first (they resolve for that vendor) and the
 * app's own bindings after them, bounded so a declaration cannot grow forever.
 */
// Match the original Settings row and its credential destination, not its
// display name, sanitized ID, model selection or a coincidentally named file.
function endpointIdentity(entry) {
  return JSON.stringify([normalizeBaseUrl(entry.baseUrl), String(entry.apiStyle || "chat_completions")]);
}

function settingsIdentity(entry) {
  return JSON.stringify([String(entry.appProviderId || entry.id), ...JSON.parse(endpointIdentity(entry))]);
}

function alternativeId(entry, suffix = 1) {
  const source = String(entry.appProviderId || entry.id);
  const flat = source.replace(/[^a-zA-Z0-9]/g, "").slice(0, 40) || "provider";
  const digest = crypto.createHash("sha256").update(source).digest("hex").slice(0, 10);
  return suffix === 1 ? `p_app_${flat}_${digest}` : `p_app_${flat.slice(0, 36)}_${digest}_${suffix}`;
}

function legacyAppIdMatches(entry, id) {
  const folded = String(id).toLowerCase();
  if (folded === entry.id.toLowerCase() || folded === alternativeId(entry).toLowerCase()) return true;
  const stem = alternativeId(entry, 2).slice(0, -1).toLowerCase();
  return folded.startsWith(stem) && /^[0-9]+$/.test(folded.slice(stem.length));
}

function mergeCatalogue(curated, synced, options) {
  const merged = [];
  const seenEndpoints = new Set();

  const curatedByUrl = new Map();
  for (const entry of Array.isArray(curated) ? curated : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    if (!key || curatedByUrl.has(key)) continue;
    curatedByUrl.set(key, entry);
  }

  // Custom pool IDs own credential files. Reserve them before assigning any
  // Settings IDs so an ID collision can never make two cards share credentials.
  const customByUrl = new Map();
  const customIds = new Set();
  for (const entry of Array.isArray(options && options.customs) ? options.customs : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    const id = String(entry.id).toLowerCase();
    if (!key || customByUrl.has(key) || customIds.has(id)) continue;
    customByUrl.set(key, entry);
    customIds.add(id);
  }
  const blockedIds = new Set((options?.reservedIds || []).map(id => String(id).toLowerCase()));
  const usedIds = new Set([...customIds, ...blockedIds]);
  const owners = options?.owners || [];
  const assigned = new Map(owners.map(record => [record.identity, record.id]));
  const owned = new Map(owners.map(record => [record.id.toLowerCase(), record.identity]));
  function hasDurableOwner(entry) {
    const identity = settingsIdentity(entry);
    const id = assigned.get(identity)?.toLowerCase();
    return Boolean(id && !usedIds.has(id) && owned.get(id) === identity);
  }
  const syncedByUrl = new Map();
  for (const entry of Array.isArray(synced) ? synced : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    if (!key) continue;
    const previous = syncedByUrl.get(key);
    if (!previous || (!hasDurableOwner(previous) && hasDurableOwner(entry))) {
      syncedByUrl.set(key, entry);
    }
  }
  const curatedIds = new Set([...curatedByUrl.values()].map(entry => entry.id.toLowerCase()));
  const preferredCounts = new Map();
  for (const entry of syncedByUrl.values()) {
    const match = curatedByUrl.get(normalizeBaseUrl(entry.baseUrl));
    const preferred = (match && endpointIdentity(match) === endpointIdentity(entry) ? match.id : entry.id).toLowerCase();
    preferredCounts.set(preferred, (preferredCounts.get(preferred) || 0) + 1);
  }

  function uniqueAppId(entry, preferredId) {
    const identity = settingsIdentity(entry);
    const existing = assigned.get(identity);
    if (existing && !usedIds.has(existing.toLowerCase()) &&
        owned.get(existing.toLowerCase()) === identity) {
      usedIds.add(existing.toLowerCase());
      return existing;
    }
    const folded = preferredId.toLowerCase();
    if (!usedIds.has(folded) && !owned.has(folded) &&
        preferredCounts.get(folded) === 1) {
      usedIds.add(folded);
      return preferredId;
    }
    let suffix = 1;
    let candidate = alternativeId(entry, suffix);
    while (usedIds.has(candidate.toLowerCase()) || owned.has(candidate.toLowerCase()) ||
           curatedIds.has(candidate.toLowerCase()) || preferredCounts.has(candidate.toLowerCase())) {
      candidate = alternativeId(entry, ++suffix);
    }
    usedIds.add(candidate.toLowerCase());
    return candidate;
  }

  for (const entry of syncedByUrl.values()) {
    const key = normalizeBaseUrl(entry.baseUrl);
    if (seenEndpoints.has(key)) continue;
    seenEndpoints.add(key);
    const curatedMatch = curatedByUrl.get(key);
    const preferredId = curatedMatch && endpointIdentity(curatedMatch) === endpointIdentity(entry) ? curatedMatch.id : entry.id;
    const id = uniqueAppId(entry, preferredId);
    merged.push(
      curatedMatch
        ? { ...entry, id, models: mergeModels(curatedMatch.models, entry.models) }
        : { ...entry, id },
    );
  }

  // A custom provider keeps its own ID and its models stay ahead of curated
  // supplements, so an operator's 25th model is not silently discarded.
  for (const entry of customByUrl.values()) {
    const key = normalizeBaseUrl(entry.baseUrl);
    if (seenEndpoints.has(key)) continue;
    seenEndpoints.add(key);
    const curatedMatch = curatedByUrl.get(key);
    merged.push({
      ...entry,
      origin: entry.origin || "custom",
      models: curatedMatch ? mergeModels(entry.models, curatedMatch.models) : mergeModels(entry.models, []),
    });
  }

  if (options && options.configuredOnly && merged.length > 0) return merged;

  for (const entry of Array.isArray(curated) ? curated : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    if (key && seenEndpoints.has(key)) continue;
    const folded = String(entry.id).toLowerCase();
    if (usedIds.has(folded)) continue;
    const owner = owned.get(folded);
    // A static starter may serve its established destination, never a pool
    // previously bound to a different Settings endpoint.
    if (owner && JSON.stringify(JSON.parse(owner).slice(1)) !== endpointIdentity(entry)) continue;
    if (key) seenEndpoints.add(key);
    usedIds.add(String(entry.id).toLowerCase());
    merged.push({ ...entry, origin: entry.origin || "catalogue" });
  }
  return merged;
}

function providerDeclarations(entries) {
  const seenIds = new Set();
  return (Array.isArray(entries) ? entries : []).map((preset) => {
    if (typeof preset.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(preset.id)) {
      throw new Error(`Refusing to declare an invalid provider id: ${String(preset.id)}.`);
    }
    if (seenIds.has(preset.id.toLowerCase())) {
      throw new Error(`Refusing to declare duplicate provider id ${preset.id}; pool credentials must never be shared.`);
    }
    seenIds.add(preset.id.toLowerCase());
    const problem = baseUrlProblem(preset.baseUrl);
    if (problem) {
      throw new Error(`Refusing to declare ${preset.id}: ${problem}. The manifest is published with the plugin.`);
    }
    return {
      id: preset.id,
      name: preset.name,
      category: preset.category || "Key Pool",
      description: `Rotating key pool for ${String(preset.name).replace(/\s*key pool$/i, "")}. Add one or more API keys in the Key Pool panel, then connect this provider; every request draws the next healthy key.`,
      vendorKey: preset.vendorKey,
      baseUrl: preset.baseUrl,
      apiStyle: preset.apiStyle,
      authKind: "oauth",
      oauth: { loginLabel: "Connect key pool" },
      models: (preset.models || []).map((model) => ({ ...model })),
    };
  });
}

function providerDomains(entries) {
  const hosts = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const raw = String((entry && entry.baseUrl) || "").trim();
    if (!raw) continue;
    try {
      const hostname = new URL(raw).hostname.toLowerCase();
      if (hostname) hosts.add(hostname);
    } catch {
      /* an entry without a usable URL cannot contribute a domain */
    }
  }
  return [...hosts].sort();
}

/**
 * Why `entryFromRow` refused a row, in the panel's words.
 *
 * Sync drops what it cannot back with a pool. Silence about *why* is what makes
 * sync look broken, so the panel reports these instead of a bare count.
 */
function skipReason(row) {
  if (!row) return "empty row";
  if (row.enabled === 0 || row.enabled === false) return "disabled in PI-Desktop";
  if (row.owner_plugin_id) return `owned by ${row.owner_plugin_id}`;
  if (!/^https?:\/\//i.test(String(row.base_url || "").trim())) return "no base URL";
  const problem = baseUrlProblem(row.base_url);
  if (problem) return problem.charAt(0).toUpperCase() + problem.slice(1);
  if (!poolIdForRow(row)) return "unusable provider id";
  if (modelsForRow(row).length === 0) return "no models bound";
  return null;
}

/** The rows sync will skip, each with a reason, for the panel's sync report. */
function skippedRows(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (entryFromRow(row)) continue;
    out.push({
      name: String((row && row.name) || (row && row.id) || "?"),
      reason: skipReason(row) || "not usable",
    });
  }
  return out;
}

/* ------------------------------------------------------------- change check */

/**
 * How many models one app row binds, unparsed and uncapped.
 *
 * The fingerprint needs the *table's* shape, not the pool's transformed view, so
 * this reads `config_json` directly instead of going through `modelsForRow`
 * (which drops unusable ids and caps the list at MAX_SYNCED_MODELS).
 */
function rowModelCount(row) {
  try {
    const parsed = JSON.parse(String((row && row.config_json) || "{}"));
    return Array.isArray(parsed && parsed.models) ? parsed.models.length : 0;
  } catch {
    return 0;
  }
}

/**
 * A cheap fingerprint of the app's provider table — everything the catalogue is
 * built from, hashed: ids, `updated_at`, name, endpoint, API style, whether the row
 * is enabled, who owns it, and how many models it binds.
 *
 * The endpoint and the flags are the point. They were missing, so editing a base
 * URL in Settings left the fingerprint identical, the sync was skipped, and the
 * manifest kept declaring the old endpoint — every request then went to a host the
 * operator had already replaced. A disabled provider (or one a plugin has taken
 * over) has the same problem in the other direction: its card stayed in the pool.
 * This is what lets a sync run often — from every panel poll and on a timer —
 * without rewriting the manifest: when the fingerprint is unchanged the whole
 * sync is skipped, so nothing touches the disk. A read error is part of the
 * fingerprint, so a table that becomes readable again re-syncs on the next pass.
 *
 * @param {Array<object>} rows rows from `readAppProviders`
 * @param {string|null} [error] the error that read reported, if any
 * @returns {string} hex digest
 */
function providerFingerprint(rows, error) {
  const parts = (Array.isArray(rows) ? rows : [])
    .map((row) => [
      String((row && row.id) || ""),
      String((row && row.updated_at) ?? ""),
      String((row && row.name) || ""),
      String((row && row.base_url) || ""),
      String((row && row.api_style) || ""),
      row && (row.enabled === 0 || row.enabled === false) ? 0 : 1,
      String((row && row.owner_plugin_id) || ""),
      rowModelCount(row),
    ])
    // Row order is not part of the table's meaning: an unordered SELECT must not
    // look like a change. Ids are unique, so the id is the whole sort key.
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ error: error ? String(error) : "", rows: parts }))
    .digest("hex")
    .slice(0, 32);
}

/**
 * How many model ids the app's rows contribute beyond the curated list for the
 * same endpoint — "what the merge added", for the panel's sync report.
 *
 * Curated model ids first is the merge's own rule (`mergeCatalogue`), so this is
 * the count of ids that would disappear again if the app row went away.
 */
function countAppOnlyModels(curated, entries) {
  const curatedByUrl = new Map();
  for (const entry of Array.isArray(curated) ? curated : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    if (!key) continue;
    if (!curatedByUrl.has(key)) curatedByUrl.set(key, new Set());
    for (const model of Array.isArray(entry.models) ? entry.models : []) {
      const id = typeof model === "string" ? model.trim() : String((model && model.id) || "").trim();
      if (id) curatedByUrl.get(key).add(id);
    }
  }

  let count = 0;
  const seen = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.id) continue;
    const key = normalizeBaseUrl(entry.baseUrl);
    // The merge keeps one card per endpoint, so only the first row counts.
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const known = curatedByUrl.get(key);
    for (const model of Array.isArray(entry.models) ? entry.models : []) {
      const id = typeof model === "string" ? model.trim() : String((model && model.id) || "").trim();
      if (id && !(known && known.has(id))) count += 1;
    }
  }
  return count;
}

module.exports = {
  OWNER_PLUGIN_ID,
  MAX_SYNCED_MODELS,
  normalizeBaseUrl,
  endpointIdentity,
  settingsIdentity,
  legacyAppIdMatches,
  poolIdForRow,
  modelsForRow,
  entryFromRow,
  skipReason,
  skippedRows,
  readAppProviders,
  providerFingerprint,
  rowModelCount,
  countAppOnlyModels,
  connectedPoolIds,
  mergeCatalogue,
  mergeModels,
  MAX_MERGED_MODELS,
  baseUrlProblem,
  providerDeclarations,
  providerDomains,
};
