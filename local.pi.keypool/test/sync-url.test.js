"use strict";

/**
 * What a synced provider row is allowed to put into the manifest.
 *
 * Two holes, one mechanism:
 *
 *   1. The change fingerprint hashed only a row's id, `updated_at` and model
 *      count, while the catalogue is built from its name, endpoint, API style,
 *      `enabled` flag and owning plugin. Editing a base URL (or turning a provider
 *      off) therefore left the fingerprint untouched, the sync was skipped, and the
 *      manifest kept pointing at the old endpoint.
 *   2. `base_url` went into the manifest verbatim. A URL of the form
 *      `https://user:token@host/v1` turned that credential into part of a shipped,
 *      world-readable file — and `net.domains` was empty, so the plugin asked for
 *      `net.anyHost` and declared nothing at all.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const sync = require("../lib/sync");

const ROW = {
  id: "d86ea8b8-4ddb-4a24-9176-03e04106d7c5",
  name: "example",
  vendor_key: "custom",
  api_style: "chat_completions",
  base_url: "https://api.example.test/v1",
  enabled: 1,
  owner_plugin_id: null,
  updated_at: "2026-02-11 09:00:00",
  config_json: JSON.stringify({ models: [{ id: "example-1" }] }),
};

function fingerprintOf(overrides) {
  return sync.providerFingerprint([{ ...ROW, ...overrides }], null);
}

test("a base-URL edit re-syncs", () => {
  assert.notEqual(
    fingerprintOf({ base_url: "https://api.example.test/v2" }),
    sync.providerFingerprint([ROW], null),
    "the endpoint is part of what the catalogue is built from",
  );
});

test("a provider that is switched off or taken over re-syncs", () => {
  const base = sync.providerFingerprint([ROW], null);
  assert.notEqual(fingerprintOf({ enabled: 0 }), base, "a disabled row must not keep its pool card");
  assert.notEqual(fingerprintOf({ owner_plugin_id: "local.pi.keypool" }), base, "nor must an owned row");
  assert.notEqual(fingerprintOf({ name: "renamed" }), base, "a rename reaches the pool card's title");
  assert.notEqual(fingerprintOf({ api_style: "responses" }), base, "the API style changes the probe");
});

test("a base URL that carries credentials is never turned into a pool", () => {
  const withCredentials = { ...ROW, base_url: "https://user:s3cret-token@api.example.test/v1" };
  assert.equal(sync.entryFromRow(withCredentials), null, "the row is skipped");
  assert.match(sync.skipReason(withCredentials), /credentials/i, "and the panel is told why");

  assert.match(sync.skipReason({ ...ROW, base_url: "https://@api.example.test/v1" }), /credentials/i);
});

test("a declaration never carries credentials into the manifest", () => {
  const entry = { ...sync.entryFromRow(ROW), baseUrl: "https://user:s3cret-token@api.example.test/v1" };
  assert.throws(
    () => sync.providerDeclarations([entry]),
    /credentials/i,
    "declaring it would publish the credential with the plugin",
  );
});

test("the endpoints are declared as bare hostnames", () => {
  const entries = [
    sync.entryFromRow(ROW),
    sync.entryFromRow({ ...ROW, id: "second-row", base_url: "https://API.Other.test:8443/v1" }),
    sync.entryFromRow({ ...ROW, id: "third-row", base_url: "https://api.example.test/v2" }),
  ];
  assert.deepEqual(
    sync.providerDomains(entries),
    ["api.example.test", "api.other.test"],
    "lowercased, port-free, deduplicated and sorted",
  );
});
