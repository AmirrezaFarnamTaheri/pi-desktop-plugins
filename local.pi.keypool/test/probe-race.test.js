"use strict";

// Sync reads the real app database and rewrites the real manifest; this suite
// drives the probe path only.
process.env.PI_KEYPOOL_DISABLE_SYNC = "1";

/**
 * In-flight probe checks.
 *
 * `probeOne` awaits a network round trip and then writes the outcome onto a key.
 * An operator can replace that key's secret during the round trip, and replacing
 * a secret deliberately clears the old credential's cooldown, backoff and quota
 * (`lib/pool.js` `updateKey`). These tests hold the network reply open by hand,
 * swap the secret, and only then answer — the one ordering that produces the bug.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-race-"));

/** Fetches the test answers by hand, in order. */
const inflight = [];

globalThis.pi = {
  log() {
    /* the suite asserts on results, not on the log */
  },
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  net: {
    fetch(request) {
      return new Promise((resolve) => inflight.push({ request, resolve }));
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: { async registerTool() {}, async unregisterTool() {} },
  ui: { async openPanel() {}, async showToast() {} },
};

const plugin = require("../main");
const presets = require("../lib/presets");

const OLD_SECRET = "sk-live-oooooooooooooooo";
const NEW_SECRET = "sk-live-nnnnnnnnnnnnnnnn";

test.before(async () => {
  await plugin.__internals.initStore();
});

test.after(async () => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const probe = (keyId) => plugin.__internals.probeOne("openai", keyId);

test("a probe that started against the old secret does not land on the replacement", async () => {
  const added = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    label: "primary",
    secret: OLD_SECRET,
  });
  assert.equal(added.ok, true);
  const keyId = added.keyId;

  // Start the probe. It is now parked inside `await fetch(...)`.
  const running = probe(keyId);
  assert.equal(inflight.length, 1, "the probe reached the network and is waiting");

  // The operator replaces the credential while the probe is in flight. That
  // clears the penalty the old credential had earned.
  const replaced = await plugin.onPanelInvoke("keypool.updateKey", {
    providerId: "openai",
    keyId,
    patch: { secret: NEW_SECRET },
  });
  assert.equal(replaced.ok, true);

  // The old credential's answer arrives now: a long bench, measured against a
  // secret the pool no longer holds.
  inflight[0].resolve({ status: 429, headers: { "retry-after": "600" }, bodyText: "" });
  const result = await running;

  const entry = result.results.find((row) => row.keyId === keyId);
  assert.equal(entry.ok, false, "the probe result itself is still reported");
  assert.equal(entry.applied, false, "it was not committed");
  assert.equal(entry.discarded, "secret_changed", "and the reason is recorded");

  const view = result.pool.keys.find((row) => row.id === keyId);
  assert.equal(view.state, "ready", "the new credential is not benched by the old one's failure");
  assert.equal(view.cooldownMs, 0);
  assert.equal(view.backoffLevel, 0);
  assert.equal(view.lastOutcome, null, "no outcome was written for a credential nobody probed");
  assert.equal(view.quota.remainingRequests, null, "no quota was adopted from the old key");
  assert.equal(view.masked, require("../lib/pool").maskSecret(NEW_SECRET), "the secret really was replaced");

  assert.ok(
    plugin.__internals.probeDiscards.secret_changed >= 1,
    "the discard is counted, so it is observable without a UI",
  );
});

test("a probe against an unchanged key still applies exactly as before", async () => {
  const running = probe("k1");
  assert.equal(inflight.length, 2);

  inflight[1].resolve({ status: 429, headers: { "retry-after": "120" }, bodyText: "" });
  const result = await running;

  const entry = result.results[0];
  assert.equal(entry.applied, true);
  assert.equal(entry.discarded, null);

  const view = result.pool.keys.find((row) => row.id === "k1");
  assert.equal(view.state, "cooldown", "an unchanged key is benched by its own failure");
  assert.ok(view.cooldownMs >= 119_000, `expected about 120s, got ${view.cooldownMs}`);
  assert.equal(view.backoffLevel, 1);
});

test("a successful probe on an unchanged key still clears the bench", async () => {
  const running = probe("k1");
  assert.equal(inflight.length, 3);

  inflight[2].resolve({
    status: 200,
    headers: { "x-ratelimit-limit-requests": "500", "x-ratelimit-remaining-requests": "42" },
    bodyText: "{}",
  });
  const result = await running;

  assert.equal(result.results[0].applied, true);
  const view = result.pool.keys.find((row) => row.id === "k1");
  assert.equal(view.state, "ready");
  assert.equal(view.cooldownMs, 0);
  assert.equal(view.backoffLevel, 0);
  assert.equal(view.quota.remainingRequests, 42);
});

test("a probe whose key is removed mid-flight is discarded and says so", async () => {
  const running = probe("k1");
  assert.equal(inflight.length, 4);

  const removed = await plugin.onPanelInvoke("keypool.removeKey", { providerId: "openai", keyId: "k1" });
  assert.equal(removed.ok, true);

  inflight[3].resolve({ status: 200, headers: {}, bodyText: "{}" });
  const result = await running;

  const entry = result.results[0];
  assert.equal(entry.applied, false);
  assert.equal(entry.discarded, "key_removed");
  assert.equal(result.pool.keys.length, 0, "the pool stays empty; nothing was resurrected");
  assert.ok(plugin.__internals.probeDiscards.key_removed >= 1);
});

test("the credential identity is a digest, not the secret", () => {
  const fingerprint = plugin.__internals.secretFingerprint;
  assert.equal(fingerprint(OLD_SECRET), fingerprint(OLD_SECRET), "stable for the same secret");
  assert.notEqual(fingerprint(OLD_SECRET), fingerprint(NEW_SECRET), "different for a different secret");
  assert.equal(fingerprint(OLD_SECRET).length, 16);
  assert.ok(!fingerprint(OLD_SECRET).includes("sk-live"), "the digest never carries key material");
});

test("an older in-flight success cannot erase a newly recorded cooldown", async () => {
  const added = await plugin.onPanelInvoke("keypool.addKey", { providerId: "openai", label: "cooldown", secret: NEW_SECRET });
  assert.equal(added.ok, true);
  const old = probe(added.keyId);
  const newer = probe(added.keyId);
  inflight.at(-1).resolve({ status: 429, headers: { "retry-after": "120" }, bodyText: "" });
  await newer;
  inflight.at(-2).resolve({ status: 200, headers: {}, bodyText: "{}" });
  const result = await old;
  assert.equal(result.results[0].applied, false);
  assert.equal(result.results[0].discarded, "outcome_changed");
  assert.equal(result.pool.keys.find(k => k.id === added.keyId).state, "cooldown");
  assert.throws(() => plugin.__internals.assignKey("openai"), /cooldown|unavailable|benched/i);
});

test("an overlapping success cannot discard a subsequently received rate limit", async () => {
  const added = await plugin.onPanelInvoke("keypool.addKey", { providerId: "openai", label: "late failure", secret: "fixture-late-failure-key" });
  assert.equal(added.ok, true);
  const success = probe(added.keyId);
  const failure = probe(added.keyId);
  inflight.at(-2).resolve({ status: 200, headers: {}, bodyText: "{}" });
  await success;
  inflight.at(-1).resolve({ status: 429, headers: { "retry-after": "120" }, bodyText: "" });
  const result = await failure;
  assert.equal(result.results[0].applied, true);
  const key = result.pool.keys.find(k => k.id === added.keyId);
  assert.equal(key.state, "cooldown");
  assert.ok(key.cooldownMs >= 119000);
});

test("overlapping failures preserve the longest recorded deadline", async () => {
  const added = await plugin.onPanelInvoke("keypool.addKey", { providerId: "openai", label: "long failure", secret: "fixture-long-failure-key" });
  assert.equal(added.ok, true);
  const long = probe(added.keyId);
  const short = probe(added.keyId);
  inflight.at(-2).resolve({ status: 429, headers: { "retry-after": "600" }, bodyText: "" });
  await long;
  inflight.at(-1).resolve({ status: 429, headers: { "retry-after": "5" }, bodyText: "" });
  const result = await short;
  assert.equal(result.results[0].applied, true);
  assert.ok(result.pool.keys.find(k => k.id === added.keyId).cooldownMs >= 599000);
});


test("a probe result from the previous endpoint cannot bench a key after provider reconfiguration", async () => {
  const added = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    label: "endpoint race",
    secret: "sk-live-endpoint-race-000000",
  });
  assert.equal(added.ok, true);
  const keyId = added.keyId;
  const preset = presets.getPreset("openai");
  const original = { baseUrl: preset.baseUrl, apiStyle: preset.apiStyle };

  try {
    const running = probe(keyId);
    const request = inflight.at(-1).request;
    assert.match(request.url, /api\.openai\.com/, "the request started against endpoint A");

    const file = path.join(dataDir, "openai.json");
    const before = fs.readFileSync(file);
    const backup = fs.readFileSync(file + ".bak");
    preset.baseUrl = "https://new-endpoint.example/v1";
    preset.apiStyle = "responses";
    inflight.at(-1).resolve({ status: 429, headers: { "retry-after": "600" }, bodyText: "" });
    const result = await running;

    assert.equal(result.results[0].applied, false);
    assert.equal(result.results[0].discarded, "provider_config_changed");
    const view = result.pool.keys.find((row) => row.id === keyId);
    assert.equal(view.state, "ready", "endpoint A's failure cannot bench the key for endpoint B");
    assert.equal(view.cooldownMs, 0);
    assert.ok(plugin.__internals.probeDiscards.provider_config_changed >= 1);
    assert.ok(fs.readFileSync(file).equals(before));
    assert.ok(fs.readFileSync(file + ".bak").equals(backup), "discard leaves recovery bytes untouched");
  } finally {
    preset.baseUrl = original.baseUrl;
    preset.apiStyle = original.apiStyle;
  }
});
