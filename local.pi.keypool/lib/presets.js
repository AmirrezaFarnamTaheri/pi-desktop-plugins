"use strict";

/**
 * The pool catalogue.
 *
 * Three layers:
 *
 *   curated  — `lib/catalogue.json`, the providers worth offering on a fresh
 *              install (endpoints and model ids taken from the app's own
 *              models.dev catalogue, not from memory).
 *   synced   — built at runtime from the app's provider table by `lib/sync.js`,
 *              so any provider you configure in Settings — including a custom
 *              one whose base URL you typed — gets a pool of its own.
 *   custom   — added from the Key Pool panel itself and stored by `main.js`.
 *              They are a *third* input to the merge, not a pool file that only
 *              the panel knows about: `overview()` re-syncs on every poll and
 *              `setSynced` replaces the whole list, so a provider that is not in
 *              the merge disappears from the panel (and from the manifest) two
 *              seconds after it was added.
 *
 * `PRESETS` is exported as a **mutable array that keeps its identity**, because
 * callers hold references to it (`overview()`, `providerIds()`, the tests) and a
 * sync must be visible through those references without a reload.
 */

const CURATED = require("./catalogue.json");
const sync = require("./sync");

const PRESETS = CURATED.map((entry) => ({ ...entry, origin: entry.origin || "catalogue" }));
let synced = [];
let customs = [];
/**
 * Model selections the operator made in the Key Pool panel, per provider id.
 *
 * They are *not* a property of the merge inputs: a provider can come from the
 * curated catalogue, from the app's table or from the panel itself, and the whole
 * point is that the plugin can configure the model list of any of them. So an
 * override is applied after `mergeCatalogue` — see `setSynced` — and `PRESETS`
 * therefore carries it, which is what `manifestProviders()` publishes and what
 * `overview()` shows on the card.
 */
let overrides = new Map();
/** The merge itself, before overrides: reversing one needs the original. */
let merged = PRESETS.slice();
let index = buildIndex(PRESETS);

function buildIndex(entries) {
  return new Map(entries.map((preset) => [preset.id, preset]));
}

function replaceAll(entries) {
  PRESETS.length = 0;
  PRESETS.push(...entries);
  index = buildIndex(PRESETS);
}

/**
 * Replace the model list of every provider the operator configured, on top of a
 * merged catalogue. Ids that were already declared keep their metadata
 * (`contextWindow`, `maxTokens`), so configuring a list cannot silently reset the
 * context window the host uses for those ids.
 */
function withOverrides(entries) {
  if (overrides.size === 0) return entries;
  return entries.map((entry) => {
    const ids = overrides.get(entry.id);
    if (!ids) return entry;
    const known = new Map((entry.models || []).map((model) => [model.id, model]));
    return { ...entry, models: ids.map((id) => ({ ...(known.get(id) || {}), id })) };
  });
}

/**
 * Entries synced from the app, merged with the curated ones and with the
 * providers the operator added in the panel.
 *
 * `options.customs` is the third input: `origin: "custom"` entries read from the
 * plugin's own `providers.json`. They are merged before the `configuredOnly`
 * decision in `sync.mergeCatalogue`, so a build that mirrors the app instead of
 * offering the curated starters keeps them.
 *
 * `options.configuredOnly` makes the pool mirror the app: the curated starter
 * set is dropped once the app has providers of its own, so the list shows what
 * you actually configured instead of every vendor the plugin knows about.
 *
 * The operator's model selections (`setOverrides`) are applied *after* the merge,
 * so they win over every input — including the app's own model bindings.
 */
function setSynced(entries, options) {
  const settings = options && typeof options === "object" ? options : {};
  synced = Array.isArray(entries) ? entries.filter(Boolean) : [];
  customs = Array.isArray(settings.customs) ? settings.customs.filter(Boolean) : [];
  merged = sync.mergeCatalogue(CURATED, synced, { ...settings, customs });
  replaceAll(withOverrides(merged));
  return PRESETS;
}

/** The operator's model selections, by provider id. */
function setOverrides(source) {
  if (source instanceof Map) overrides = new Map(source);
  else overrides = new Map(Object.entries(source && typeof source === "object" ? source : {}));
  return overrides;
}

/** Re-apply the current overrides to the catalogue already in place. */
function applyOverrides() {
  replaceAll(withOverrides(merged));
  return PRESETS;
}

/** Forget one provider's selection: the next merge decides its models again. */
function dropOverride(providerId) {
  return overrides.delete(String(providerId ?? ""));
}

/** The selection configured for one provider, or null. */
function overrideFor(providerId) {
  return overrides.get(String(providerId ?? "")) || null;
}

function getPreset(id) {
  return index.get(String(id ?? "")) || null;
}

function hasPreset(id) {
  return index.has(String(id ?? ""));
}

function providerIds() {
  return PRESETS.map((preset) => preset.id);
}

function curatedEntries() {
  return CURATED;
}

function syncedEntries() {
  return synced;
}

/** The custom providers the last merge was given, as catalogue entries. */
function customEntries() {
  return customs;
}

/**
 * The `contributes.providers` block, derived from the live catalogue so the
 * manifest and the probes can never drift apart.
 *
 * `PRESETS` is the merge *with* the operator's model selections applied, so a
 * selection made in the panel reaches the manifest a restart reads without this
 * function needing to know where it is stored.
 */
function manifestProviders() {
  return sync.providerDeclarations(PRESETS);
}

module.exports = {
  PRESETS,
  CURATED,
  getPreset,
  hasPreset,
  providerIds,
  manifestProviders,
  setSynced,
  setOverrides,
  applyOverrides,
  dropOverride,
  overrideFor,
  curatedEntries,
  syncedEntries,
  customEntries,
};
