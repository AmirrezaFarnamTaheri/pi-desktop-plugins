"use strict";

/**
 * The pool catalogue.
 *
 * Two layers:
 *
 *   curated  — `lib/catalogue.json`, the providers worth offering on a fresh
 *              install (endpoints and model ids taken from the app's own
 *              models.dev catalogue, not from memory).
 *   synced   — built at runtime from the app's provider table by `lib/sync.js`,
 *              so any provider you configure in Settings — including a custom
 *              one whose base URL you typed — gets a pool of its own.
 *
 * `PRESETS` is exported as a **mutable array that keeps its identity**, because
 * callers hold references to it (`overview()`, `providerIds()`, the tests) and a
 * sync must be visible through those references without a reload.
 */

const CURATED = require("./catalogue.json");
const sync = require("./sync");

const PRESETS = CURATED.map((entry) => ({ ...entry, origin: entry.origin || "catalogue" }));
let synced = [];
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
 * Entries synced from the app, merged with the curated ones.
 *
 * `options.configuredOnly` makes the pool mirror the app: the curated starter
 * set is dropped once the app has providers of its own, so the list shows what
 * you actually configured instead of every vendor the plugin knows about.
 */
function setSynced(entries, options) {
  synced = Array.isArray(entries) ? entries.filter(Boolean) : [];
  replaceAll(sync.mergeCatalogue(CURATED, synced, options));
  return PRESETS;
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

/**
 * The `contributes.providers` block, derived from the live catalogue so the
 * manifest and the probes can never drift apart.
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
  curatedEntries,
  syncedEntries,
};
