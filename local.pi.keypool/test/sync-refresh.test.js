"use strict";

/**
 * Mid-session refresh.
 *
 * The live bug these cover: a provider configured in Settings while the plugin was
 * already running never reached the pool. `syncProviders()` only ran from `onLoad`,
 * and a packaged host re-reads a plugin manifest on (re)load only.
 *
 * So sync now re-checks the app's provider table cheaply (a fingerprint of ids,
 * `updated_at` and model count), rewrites the manifest when it moved, declares the
 * merged list to the host at load through `pi.provider.register(name, config)` —
 * positional, and drained by the host once at startup — and reports on every result
 * whether the running app is still on the old list (`needsReload`).
 *
 * No real SQLite here: `readAppProviders` is stubbed, and the manifest is written to
 * a temp directory instead of the shipped one.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-refresh-manifest-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-refresh-data-"));
// Read at call time, so this keeps every write out of the repository.
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;

const NVIDIA_ROW = {
  id: "a2cf5ddb-1f4e-4b7a-9c31-0d5e6f7a8b90",
  name: "NVIDIA",
  vendor_key: "nvidia",
  api_style: "chat_completions",
  base_url: "https://integrate.api.nvidia.com/v1",
  enabled: 1,
  owner_plugin_id: null,
  updated_at: "2026-02-11 09:00:00",
  config_json: JSON.stringify({
    models: [
      { id: "moonshotai/kimi-k3.1-pro", contextWindow: 262_144, maxTokens: 16_384 },
      { id: "z-ai/glm-5.3-flash", contextWindow: 131_072, maxTokens: 8_192 },
      { id: "thinkingmachines/inkling-2-mini", contextWindow: 131_072, maxTokens: 8_192 },
    ],
  }),
};

/** A provider on an endpoint the curated catalogue does not know. */
const CUSTOM_ROW = {
  id: "c0ffee11-2222-4333-8444-555566667777",
  name: "Verboo",
  vendor_key: "custom",
  api_style: "chat_completions",
  base_url: "https://code.verboo.ai/router/v1",
  enabled: 1,
  owner_plugin_id: null,
  updated_at: "2026-02-11 09:10:00",
  config_json: JSON.stringify({ models: [{ id: "deepseek-v4.1-flash-1017" }] }),
};

/** A second custom provider, added while the plugin runs. */
const LATE_ROW = {
  id: "c0ffee11-8888-4999-8aaa-bbbbccccdddd",
  name: "Late",
  vendor_key: "custom",
  api_style: "chat_completions",
  base_url: "https://api.late.example/v1",
  enabled: 1,
  owner_plugin_id: null,
  updated_at: "2026-02-11 09:20:00",
  config_json: JSON.stringify({ models: [{ id: "late-model-1" }] }),
};

/** The app's provider table, as `sync.readAppProviders` reports it. */
let appRows = [NVIDIA_ROW, CUSTOM_ROW];

const syncLib = require("../lib/sync");
const builder = require("../tools/build-manifest");
const realReadAppProviders = syncLib.readAppProviders;
syncLib.readAppProviders = () => ({ rows: appRows, error: null });

/** Every `pi.provider.register(name, config)` the plugin made, in order. */
const registrations = [];

globalThis.pi = {
  log() {
    /* the suite asserts on results, not on the log */
  },
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  provider: {
    register(name, config) {
      registrations.push([name, config]);
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: { async registerTool() {}, async unregisterTool() {} },
  ui: { async openPanel() {}, async showToast() {} },
  net: {
    async fetch() {
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(manifestDir, "manifest.json"), "utf8"));
}

/** The sync result the panel sees, without running another pass of its own. */
function lastSync() {
  return plugin.__internals.overview().sync;
}

test.after(async () => {
  await plugin.onUnload();
  syncLib.readAppProviders = realReadAppProviders;
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  fs.rmSync(manifestDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------ load and declare */

test("a load merges the app's models into the existing card and declares it", async () => {
  await plugin.onLoad();

  const manifest = readManifest();
  const ids = manifest.contributes.providers.map((provider) => provider.id);
  const nvidia = manifest.contributes.providers.find((provider) => provider.id === "nvidia");

  assert.ok(nvidia, "the curated NVIDIA endpoint keeps its curated id");
  assert.equal(nvidia.models.length, 9, "six curated models plus three bound in PI-Desktop");
  assert.ok(
    nvidia.models.some((model) => model.id === "moonshotai/kimi-k3.1-pro"),
    "the model the user could not select",
  );

  assert.deepEqual(registrations.map(([name]) => name), ids, "one positional call per declaration");
  assert.ok(
    registrations.every(([name, config]) => config && config.id === name && Array.isArray(config.models)),
    "the second argument is the object the manifest declares",
  );

  const result = lastSync();
  assert.equal(result.registered, ids.length);
  assert.deepEqual(result.registerErrors, []);
  // Three of them on the NVIDIA card, plus the one model on the custom endpoint,
  // which has no curated counterpart at all.
  assert.equal(result.modelsMerged, 4, "every model id the app contributed beyond the curated set");
  assert.equal(result.needsReload, false, "the host was told at load, so nothing is pending");
  assert.match(result.fingerprint, /^[0-9a-f]{32}$/);
});

/* ---------------------------------------------------- a provider added mid-session */

let fingerprintAfterLoad = null;

test("a provider added while the plugin runs is picked up without a restart", () => {
  fingerprintAfterLoad = lastSync().fingerprint;
  appRows = [...appRows, LATE_ROW];

  const result = plugin.__internals.syncProviders();

  assert.equal(result.changed, true, "the manifest was rewritten");
  assert.notEqual(result.fingerprint, fingerprintAfterLoad, "the table fingerprint moved");
  assert.equal(result.synced, 3);
  const manifest = readManifest();
  assert.ok(
    manifest.contributes.providers.some((provider) => provider.baseUrl === "https://api.late.example/v1"),
    "the new provider is in the declaration a restart reads",
  );
  assert.equal(
    result.needsReload,
    true,
    "the running host cannot be handed a new list, so it needs a reload",
  );
});

test("an unchanged table re-syncs for nothing and writes no file", () => {
  const realWrite = builder.writeManifestIfChanged;
  let writes = 0;
  builder.writeManifestIfChanged = (...args) => {
    writes += 1;
    return realWrite(...args);
  };
  try {
    const result = plugin.__internals.syncProviders();
    assert.equal(result.changed, false);
    assert.equal(writes, 0, "the fingerprint short-circuits before any file work");
    assert.equal(result.fingerprint, lastSync().fingerprint);
    // The pending reload is still pending: a cheap pass must not clear the notice.
    assert.equal(result.needsReload, true);
  } finally {
    builder.writeManifestIfChanged = realWrite;
  }
});

test("the manual Sync action still does the work even when nothing moved", () => {
  const realWrite = builder.writeManifestIfChanged;
  let writes = 0;
  builder.writeManifestIfChanged = (...args) => {
    writes += 1;
    return realWrite(...args);
  };
  try {
    const result = plugin.__internals.syncProviders({ force: true });
    assert.equal(writes, 1, "force skips the fingerprint check");
    assert.equal(result.changed, false, "and the declaration was already correct");
  } finally {
    builder.writeManifestIfChanged = realWrite;
  }
});

/* ------------------------------------------------------------- the host API, absent */

test("a build without provider registration is not an error, and says a reload is needed", async () => {
  await plugin.onUnload();
  delete globalThis.pi.provider;
  const before = registrations.length;
  // A provider added while the plugin is not running: the manifest on disk is the
  // one the host read, so the load-time write leaves its list behind.
  appRows = [...appRows, { ...LATE_ROW, id: "c0ffee11-9999-4aaa-8bbb-ccccddddeeee", base_url: "https://api.later.example/v1", updated_at: "2026-02-11 09:30:00" }];

  await assert.doesNotReject(() => plugin.onLoad(), "a missing API does nothing and never throws");
  assert.equal(registrations.length, before, "no call is attempted without the API");

  const result = lastSync();
  assert.equal(result.registered, 0);
  assert.deepEqual(result.registerErrors, []);
  assert.equal(result.needsReload, true, "the host is still on the list it read at startup");
});

/* --------------------------------------------------------- the host API, refusing */

test("a refused declaration is recorded and leaves the reload notice on", async () => {
  await plugin.onUnload();
  const refused = [];
  globalThis.pi.provider = {
    register(name) {
      refused.push(name);
      throw new Error("provider.register refused");
    },
  };
  // One more row, so this load writes a manifest the running host has not read.
  appRows = [...appRows, { ...LATE_ROW, id: "c0ffee11-aaaa-4bbb-8ccc-ddddeeeeefff", base_url: "https://api.refused.example/v1", updated_at: "2026-02-11 09:40:00" }];

  await assert.doesNotReject(() => plugin.onLoad());
  assert.ok(refused.length > 0, "every declaration was attempted");

  const result = lastSync();
  assert.equal(result.registered, 0);
  assert.equal(result.registerErrors.length, refused.length, "each refusal is reported");
  assert.equal(result.registerErrors[0].error, "provider.register refused");
  assert.ok(typeof result.registerErrors[0].id === "string" && result.registerErrors[0].id.length > 0);
  assert.equal(result.needsReload, true, "the manifest changed and the host did not take it");
});
