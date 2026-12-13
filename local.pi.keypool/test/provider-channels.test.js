"use strict";

/**
 * Provider configuration channels, from the plugin side.
 *
 * PI-Desktop shows a plugin-declared provider as a vendor account it cannot
 * edit: no endpoint, no model list, no refresh. So the plugin offers that
 * configuration itself, through four channels:
 *
 *   keypool.listModels      read the provider's own list, or fall back to the
 *                           declared one with the reason it could not;
 *   keypool.setModels       persist a model selection;
 *   keypool.updateProvider  edit a provider this plugin added;
 *   keypool.removeProvider  delete one, without leaving keys on disk.
 *
 * The trap is the same one `custom-provider.test.js` describes: `overview()`
 * re-syncs on every poll, `setSynced` replaces the whole catalogue, and the
 * manifest is rebuilt from that catalogue — so a model selection that only lives
 * in memory disappears two seconds after it was made, and one that never reaches
 * the manifest disappears on restart.
 *
 * Nothing here reads the real app database, the real network or the shipped
 * manifest: the provider table is stubbed, `net.fetch` is a fixture and the
 * manifest goes to a temp directory.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-channels-manifest-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-channels-data-"));
// Read at call time, so every write stays out of the repository.
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;

const syncLib = require("../lib/sync");
const storage = require("../lib/storage");
const presets = require("../lib/presets");
const manifestBuilder = require("../tools/build-manifest");
const realReadAppProviders = syncLib.readAppProviders;

/** The app's provider table, as `sync.readAppProviders` reports it. */
let appRows = [];
syncLib.readAppProviders = () => ({ rows: appRows, error: null });

const SECRET = "sk-fixture-gateway-key-0001";
const OTHER_SECRET = "sk-fixture-gateway-key-0002";

/** What the plugin's next `net.fetch` gets back. */
let netHandler = async () => ({ status: 200, headers: {}, bodyText: "{}" });
/** The request the plugin actually sent. */
let lastRequest = null;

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
    register() {
      /* the host accepts the declaration */
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: { async registerTool() {}, async unregisterTool() {} },
  ui: { async openPanel() {} },
  net: {
    async fetch(request) {
      lastRequest = request;
      return netHandler(request);
    },
  },
};

const plugin = require("../main");

const PROVIDERS_FILE = path.join(dataDir, "providers.json");
const OVERRIDES_FILE = path.join(dataDir, "model-overrides.json");
const GW_POOL_FILE = path.join(dataDir, "gw.json");

/** The card the panel renders for one pool. */
function card(providerId) {
  const view = plugin.__internals.overview();
  return view.providers.find((provider) => provider.providerId === providerId) || null;
}

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(manifestDir, "manifest.json"), "utf8"));
}

function storedProviders() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROVIDERS_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function storedOverrides() {
  try {
    return JSON.parse(fs.readFileSync(OVERRIDES_FILE, "utf8"));
  } catch {
    return null;
  }
}

/** A provider the operator configured in PI-Desktop's own Settings. */
function appRow(id, baseUrl, updatedAt) {
  return {
    id,
    name: "Settings provider",
    vendor_key: "custom",
    api_style: "chat_completions",
    base_url: baseUrl,
    enabled: 1,
    owner_plugin_id: null,
    updated_at: updatedAt,
    config_json: JSON.stringify({ models: [{ id: "settings-model" }] }),
    has_secret: 0,
  };
}

test.before(async () => {
  await plugin.onLoad();

  // One provider the plugin added itself, with two keys…
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "gw",
    name: "Gateway",
    baseUrl: "https://gw.example/v1",
    apiStyle: "chat_completions",
    models: ["declared-a", "declared-b"],
  });
  assert.equal(added.ok, true, added.error);
  const keys = await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: "gw",
    text: `${SECRET}\n${OTHER_SECRET}`,
  });
  assert.equal(keys.ok, true, keys.error);
  assert.equal(keys.data.added.length, 2);

  // …and one with none, so "no enabled key" is reachable.
  const empty = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "empty-gw",
    name: "Empty gateway",
    baseUrl: "https://empty.example/v1",
    apiStyle: "chat_completions",
    models: ["empty-model"],
  });
  assert.equal(empty.ok, true, empty.error);
});

test.after(async () => {
  await plugin.onUnload();
  syncLib.readAppProviders = realReadAppProviders;
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  fs.rmSync(manifestDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------- listModels */

test("listModels reads the provider's own list with one pooled key", async () => {
  netHandler = async () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    bodyText: JSON.stringify({ data: [{ id: "m-b" }, { id: "m-a" }, " m-c ", { id: "" }] }),
  });

  const reply = await plugin.onPanelInvoke("keypool.listModels", { providerId: "gw" });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(reply.data.providerId, "gw");
  assert.equal(reply.data.source, "upstream", "the fetch answered, so the list is the provider's");
  assert.deepEqual(reply.data.models, [{ id: "m-a" }, { id: "m-b" }, { id: "m-c" }]);

  // The key travelled in a header on the documented probe path, never in the URL.
  assert.equal(lastRequest.url, "https://gw.example/v1/models");
  assert.match(lastRequest.headers.authorization || "", /^Bearer sk-fixture-/);

  // And it never comes back out: no secret, no digest, no header dump.
  const text = JSON.stringify(reply);
  for (const secret of [SECRET, OTHER_SECRET]) {
    assert.equal(text.includes(secret), false, "listModels must not echo a key");
  }
  assert.equal(text.includes("Bearer"), false, "nor the header it was sent in");
});

test("an upstream body is normalised: data, models, names, bounds and order", () => {
  const models = require("../lib/models");

  assert.deepEqual(models.normalizeUpstreamModels({ data: [{ id: " b " }, { id: "a" }, "c"] }), ["a", "b", "c"]);
  assert.deepEqual(models.normalizeUpstreamModels({ models: [{ name: "gpt-4o" }, { id: "gpt-4o-mini" }] }), [
    "gpt-4o",
    "gpt-4o-mini",
  ]);
  assert.deepEqual(models.normalizeUpstreamModels({ data: ["x", "", " ", "x"] }), ["x"], "deduped, empties dropped");
  assert.deepEqual(models.normalizeUpstreamModels({ data: {} }), [], "an object where a list belongs is not a list");
  assert.deepEqual(models.normalizeUpstreamModels(""), [], "an empty body lists nothing");
  assert.deepEqual(models.normalizeUpstreamModels("not json"), [], "and neither does a body that does not parse");

  assert.deepEqual(
    models.normalizeUpstreamModels({ data: ["x".repeat(257), "usable-model"] }),
    ["usable-model"],
    "upstream IDs that Save must reject are filtered before they reach the picker",
  );

  const many = models.normalizeUpstreamModels({
    data: Array.from({ length: 500 }, (_, index) => `m${String(index).padStart(3, "0")}`),
  });
  assert.equal(many.length, 200, "an upstream list is capped");
  assert.equal(many[0], "m000");
  assert.equal(many[199], "m199");
  assert.deepEqual([...many].sort(), many, "and ordered");
});

test("a refused or failed fetch falls back to the declared models with a reason", async () => {
  const declared = [{ id: "declared-a" }, { id: "declared-b" }];

  const cases = [
    { name: "401", handler: async () => ({ status: 401, headers: {}, bodyText: '{"error":"unauthorized"}' }), match: /401/ },
    { name: "403", handler: async () => ({ status: 403, headers: {}, bodyText: '{"error":"forbidden"}' }), match: /403/ },
    {
      name: "a timeout",
      handler: async () => {
        throw new Error("connect ETIMEDOUT 10.0.0.1:443");
      },
      match: /ETIMEDOUT/,
    },
    { name: "a 200 with no model ids", handler: async () => ({ status: 200, headers: {}, bodyText: "{}" }), match: /no model/i },
  ];

  for (const item of cases) {
    netHandler = item.handler;
    const reply = await plugin.onPanelInvoke("keypool.listModels", { providerId: "gw" });
    assert.equal(reply.ok, true, `${item.name}: the declared list is still an answer`);
    assert.equal(reply.data.source, "declared", `${item.name}: the list is the declared one`);
    assert.deepEqual(reply.data.models, declared, `${item.name}: the declared models, not an empty list`);
    assert.ok(typeof reply.data.message === "string" && reply.data.message.length > 0, `${item.name}: a reason`);
    assert.match(reply.data.message, item.match, `${item.name}: the reason names what happened`);
  }
});

test("listModels refuses when the pool has no enabled key", async () => {
  netHandler = async () => {
    throw new Error("the plugin must not reach the network without a key");
  };
  lastRequest = null;

  const reply = await plugin.onPanelInvoke("keypool.listModels", { providerId: "empty-gw" });
  assert.equal(reply.ok, false, "no key is a refusal, not an empty list");
  assert.equal(reply.error.code, "no_key");
  assert.match(reply.error.message, /key/i);
  assert.equal(lastRequest, null, "nothing was sent");
});

test("listModels refuses when the provider has no endpoint to ask", async () => {
  const models = require("../lib/models");
  const result = await models.fetchModels({
    preset: { id: "nowhere", name: "Nowhere", baseUrl: "" },
    secret: SECRET,
    fetch: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "no_base_url");
  assert.match(result.message, /base URL/i);
});

/* -------------------------------------------------------------- setModels */

test("setModels stores the selection and it survives the 2-second poll", async () => {
  const reply = await plugin.onPanelInvoke("keypool.setModels", {
    providerId: "gw",
    // Trimmed and deduped on the way in: three entries, two models.
    models: [" up-a ", "up-b", "up-a"],
  });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.data, {
    providerId: "gw",
    models: [{ id: "up-a" }, { id: "up-b" }],
    needsReload: true,
  });

  const stored = storedOverrides();
  assert.ok(stored, "the selection is on disk, so a restart keeps it");
  assert.deepEqual(stored.providers.gw, ["up-a", "up-b"]);

  // The poll: `overview()` re-syncs on every call and replaces the catalogue.
  // Three passes, because one would pass even if the second dropped it.
  for (const pass of [1, 2, 3]) {
    const row = card("gw");
    assert.ok(row, `the card survived poll ${pass}`);
    assert.deepEqual(row.models, ["up-a", "up-b"], `poll ${pass} kept the selection`);
  }

  // And a rebuild from a *changed* provider table — the path Settings takes.
  appRows = [appRow("settings-1", "https://settings.example/v1", "2026-02-12 10:00:00")];
  const rebuilt = plugin.__internals.syncProviders({ force: true });
  assert.equal(rebuilt.changed, true, "the app table change rewrote the manifest");
  assert.deepEqual(card("gw").models, ["up-a", "up-b"], "a forced re-sync keeps the selection");

  const declared = readManifest().contributes.providers.find((provider) => provider.id === "gw");
  assert.ok(declared, "the provider is still declared");
  assert.deepEqual(declared.models, [{ id: "up-a" }, { id: "up-b" }], "the manifest a restart reads carries it");

  const sync = plugin.__internals.overview().sync;
  assert.equal(sync.needsReload, true, "the panel is told the running host holds the old list");
});

test("a selection applies to a provider the app declared, not only to a custom one", async () => {
  const appProviderId = "p_settings1";
  assert.ok(card(appProviderId), "the app's provider has a pool card");

  const reply = await plugin.onPanelInvoke("keypool.setModels", { providerId: appProviderId, models: ["settings-override-model"] });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(card(appProviderId).models, ["settings-override-model"]);

  const declared = readManifest().contributes.providers.find((provider) => provider.id === appProviderId);
  assert.deepEqual(
    declared.models.map((model) => model.id),
    ["settings-override-model"],
    "the override replaces the Settings model list in the card and manifest",
  );
});

test("an over-limit or empty selection is refused and writes nothing", async () => {
  const before = fs.readFileSync(OVERRIDES_FILE, "utf8");
  const tooMany = Array.from({ length: 65 }, (_, index) => `model-${index}`);

  const cases = [
    { models: tooMany, match: /64/ },
    { models: [], match: /at least one/i },
    { models: [""], match: /empty/i },
    { models: ["  ", "up-a"], match: /empty/i },
    { models: ["x".repeat(257)], match: /256/ },
    { models: ["up-a", 42], match: /string/i },
    { models: "up-a", match: /list/i },
    { models: undefined, match: /list/i },
  ];

  for (const item of cases) {
    const reply = await plugin.onPanelInvoke("keypool.setModels", { providerId: "gw", models: item.models });
    assert.equal(reply.ok, false, `${String(JSON.stringify(item.models)).slice(0, 40)} must be refused`);
    assert.match(String(reply.error), item.match);
  }

  assert.equal(fs.readFileSync(OVERRIDES_FILE, "utf8"), before, "a refused selection writes nothing");
  assert.deepEqual(card("gw").models, ["up-a", "up-b"], "and the catalogue is unchanged");
});

test("a selection still lands when the app's provider table cannot be read", async () => {
  // Sync short-circuits on an unreadable table, and that must not turn a saved
  // selection into a reply about a card that never changed.
  syncLib.readAppProviders = () => ({ rows: [], error: "database is locked" });
  try {
    const reply = await plugin.onPanelInvoke("keypool.setModels", { providerId: "empty-gw", models: ["e-1", "e-2"] });
    assert.equal(reply.ok, true, reply.error);
    assert.deepEqual(card("empty-gw").models, ["e-1", "e-2"], "the card carries the selection");
    const declared = readManifest().contributes.providers.find((provider) => provider.id === "empty-gw");
    assert.deepEqual(
      declared.models.map((model) => model.id),
      ["e-1", "e-2"],
      "and the manifest a restart reads was rewritten anyway",
    );
  } finally {
    syncLib.readAppProviders = () => ({ rows: appRows, error: null });
    plugin.__internals.syncProviders({ force: true });
  }
});

/* ---------------------------------------------------------- updateProvider */

test("updateProvider refuses a provider the app or the catalogue owns", async () => {
  const curated = await plugin.onPanelInvoke("keypool.updateProvider", {
    providerId: "openai",
    baseUrl: "https://elsewhere.example/v1",
  });
  assert.equal(curated.ok, false);
  assert.match(String(curated.error), /Settings/, "it says where that endpoint belongs");
  assert.match(String(curated.error), /model list/i, "and what can still be changed here");
  assert.equal(card("openai").baseUrl, "https://api.openai.com/v1", "the curated endpoint is untouched");
  assert.equal(storedProviders().some((entry) => entry.id === "openai"), false);

  const app = await plugin.onPanelInvoke("keypool.updateProvider", {
    providerId: "p_settings1",
    baseUrl: "https://elsewhere.example/v1",
  });
  assert.equal(app.ok, false, "a provider configured in Settings is the app's to edit");
  assert.match(String(app.error), /Settings/);
  assert.equal(storedProviders().some((entry) => entry.id === "p_settings1"), false);
});

test("updateProvider edits a provider this plugin added", async () => {
  const reply = await plugin.onPanelInvoke("keypool.updateProvider", {
    providerId: "gw",
    name: "Gateway two",
    baseUrl: "https://gw2.example/v1",
    apiStyle: "responses",
    expectedDestination: { baseUrl: "https://gw.example/v1", apiStyle: "chat_completions" },
    models: ["up-a"],
  });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.data, { providerId: "gw", needsReload: true });

  const row = card("gw");
  assert.equal(row.name, "Gateway two");
  assert.equal(row.baseUrl, "https://gw2.example/v1");
  assert.equal(row.apiStyle, "responses");
  assert.deepEqual(row.models, ["up-a"], "the models sent with the update win");

  const record = storedProviders().find((entry) => entry.id === "gw");
  assert.equal(record.baseUrl, "https://gw2.example/v1");
  assert.equal(record.apiStyle, "responses");
  assert.deepEqual(record.models, ["up-a"]);

  const manifest = readManifest();
  const declared = manifest.contributes.providers.find((provider) => provider.id === "gw");
  assert.equal(declared.baseUrl, "https://gw2.example/v1", "the manifest a restart reads has the new endpoint");
  assert.equal(declared.apiStyle, "responses");
  assert.deepEqual(declared.models, [{ id: "up-a" }]);
  assert.ok(manifest.net.domains.includes("gw2.example"), "and the new host is part of the declared outbound set");
});

test("updateProvider refuses an edit that would break the declaration", async () => {
  const badStyle = await plugin.onPanelInvoke("keypool.updateProvider", { providerId: "gw", apiStyle: "telepathy" });
  assert.equal(badStyle.ok, false);

  const badUrl = await plugin.onPanelInvoke("keypool.updateProvider", { providerId: "gw", baseUrl: "ftp://gw3.example/v1" });
  assert.equal(badUrl.ok, false);

  const leaky = await plugin.onPanelInvoke("keypool.updateProvider", {
    providerId: "gw",
    baseUrl: "https://user:token@gw3.example/v1",
  });
  assert.equal(leaky.ok, false, "an endpoint carrying credentials is refused, not published");

  assert.equal(card("gw").baseUrl, "https://gw2.example/v1", "nothing was changed by a refused edit");
  assert.equal(storedProviders().find((entry) => entry.id === "gw").baseUrl, "https://gw2.example/v1");
});

test("combined provider and model edits roll back together when the override write fails", async () => {
  const beforeProvider = storedProviders().find((entry) => entry.id === "gw");
  const beforeOverrides = fs.readFileSync(OVERRIDES_FILE, "utf8");
  const originalWrite = storage.writeJsonAtomic;
  let failed = false;
  storage.writeJsonAtomic = (file, value, options) => {
    if (file === OVERRIDES_FILE && !failed) {
      failed = true;
      throw new Error("simulated model override disk failure");
    }
    return originalWrite(file, value, options);
  };
  let reply;
  try {
    reply = await plugin.onPanelInvoke("keypool.updateProvider", {
      providerId: "gw",
      name: "Gateway partial edit",
      baseUrl: "https://gw-partial.example/v1",
      apiStyle: "responses",
      expectedDestination: { baseUrl: "https://gw2.example/v1", apiStyle: "responses" },
      models: ["partial-model"],
    });
  } finally {
    storage.writeJsonAtomic = originalWrite;
  }

  assert.equal(failed, true, "the second half of the combined edit failed");
  assert.equal(reply.ok, false, "the caller receives the transaction failure");
  assert.match(String(reply.error), /previous provider and model settings were restored/i);
  assert.deepEqual(storedProviders().find((entry) => entry.id === "gw"), beforeProvider);
  assert.equal(fs.readFileSync(OVERRIDES_FILE, "utf8"), beforeOverrides);
  const recovery = JSON.parse(fs.readFileSync(storage.backupPathFor(PROVIDERS_FILE), "utf8"));
  assert.deepEqual(recovery.find(entry => entry.id === "gw"), beforeProvider, "the rejected endpoint never becomes the recovery backup");
  assert.equal(card("gw").baseUrl, beforeProvider.baseUrl);
});

test("manifest publication failures are reported and retried after permissions return", async () => {
  const originalWrite = manifestBuilder.writeManifestIfChanged;
  manifestBuilder.writeManifestIfChanged = () => {
    throw new Error("simulated manifest permission failure");
  };
  let reply;
  try {
    reply = await plugin.onPanelInvoke("keypool.setModels", {
      providerId: "gw",
      models: ["publication-pending-model"],
    });
  } finally {
    manifestBuilder.writeManifestIfChanged = originalWrite;
  }

  assert.equal(reply.ok, false, "a saved but unpublished edit is not reported as complete");
  assert.match(String(reply.error), /configuration was saved, but manifest publication failed/i);
  assert.equal(plugin.__internals.syncProviders().publicationPending, false, "the next unchanged-fingerprint sync retries publication");
  const declared = readManifest().contributes.providers.find((provider) => provider.id === "gw");
  assert.deepEqual(declared.models.map((model) => model.id), ["publication-pending-model"]);
});

test("add publishes the fallback catalogue and reports a saved-but-unpublished provider", async () => {
  const id = "fallback-gw";
  const originalRead = syncLib.readAppProviders;
  const originalWrite = manifestBuilder.writeManifestIfChanged;
  syncLib.readAppProviders = () => ({ rows: [], error: "simulated provider database unavailable" });
  manifestBuilder.writeManifestIfChanged = () => {
    throw new Error("simulated manifest permission failure");
  };
  let reply;
  try {
    reply = await plugin.onPanelInvoke("keypool.addProvider", {
      providerId: id,
      name: "Fallback gateway",
      baseUrl: "https://fallback.example/v1",
      apiStyle: "chat_completions",
      models: ["fallback-model"],
    });
  } finally {
    syncLib.readAppProviders = originalRead;
    manifestBuilder.writeManifestIfChanged = originalWrite;
  }

  assert.equal(reply.ok, false, "the provider is not claimed to be published");
  assert.match(String(reply.error), /configuration was saved, but manifest publication failed/i);
  assert.ok(storedProviders().some((entry) => entry.id === id), "the durable provider record is retained");
  assert.ok(presets.hasPreset(id), "the fallback catalogue includes the saved provider");

  const retry = plugin.__internals.syncProviders();
  assert.equal(retry.publicationPending, false, "the next sync retries publication even after the DB read failed");
  assert.ok(
    readManifest().contributes.providers.some((provider) => provider.id === id),
    "the fallback declaration reaches the manifest after write access returns",
  );
});

/* ---------------------------------------------------------- removeProvider */

test("removeProvider refuses a curated provider, and refuses while keys remain", async () => {
  const curated = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: "openai" });
  assert.equal(curated.ok, false);
  assert.match(String(curated.error), /Settings|catalogue|curated/i);
  assert.ok(card("openai"), "the curated card is still there");
  assert.ok(
    readManifest().contributes.providers.some((provider) => provider.id === "openai"),
    "and still declared",
  );

  const refused = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: "gw" });
  assert.equal(refused.ok, false, "the pool still holds keys");
  assert.match(String(refused.error), /key/i);
  assert.match(String(refused.error), /remove/i, "and it says what to do first");
  assert.ok(card("gw"), "the provider is still pooled");
  assert.ok(storedProviders().some((entry) => entry.id === "gw"));
  assert.ok(fs.existsSync(GW_POOL_FILE), "nor was its pool file touched");
});

test("removeProvider deletes the provider and its pool once the keys are gone", async () => {
  assert.ok(fs.existsSync(GW_POOL_FILE), "the pool file exists before the removal");

  // The operator deletes the last key on the card, then the provider.
  const view = plugin.__internals.overview().providers.find((provider) => provider.providerId === "gw");
  for (const key of view.pool.keys) {
    const removed = await plugin.onPanelInvoke("keypool.removeKey", { providerId: "gw", keyId: key.id });
    assert.equal(removed.ok, true, removed.error);
  }
  assert.ok(fs.existsSync(GW_POOL_FILE), "an empty pool file is still on disk");

  const reply = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: "gw" });
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.data, { providerId: "gw", removed: true });

  assert.equal(card("gw"), null, "the card is gone from the next poll");
  assert.equal(
    storedProviders().some((entry) => entry.id === "gw"),
    false,
    "the stored provider list no longer has it",
  );
  assert.equal(
    readManifest().contributes.providers.some((provider) => provider.id === "gw"),
    false,
    "and nothing is declared for it any more",
  );
  assert.equal(fs.existsSync(GW_POOL_FILE), false, "the empty pool file is deleted, not left behind unreachable");
  const overrides = storedOverrides();
  assert.equal(
    Object.prototype.hasOwnProperty.call(overrides.providers, "gw"),
    false,
    "nor is its model selection kept",
  );
});


test("provider removal refuses unreadable pools and retains the provider until deletion succeeds", async () => {
  const id = "protected-gw";
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: id,
    name: "Protected gateway",
    baseUrl: "https://protected.example/v1",
    apiStyle: "chat_completions",
    models: ["protected-model"],
  });
  assert.equal(added.ok, true, added.error);
  const addedKeys = await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: id,
    text: "sk-fixture-protected-gateway-key",
  });
  assert.equal(addedKeys.ok, true, addedKeys.error);

  const store = await plugin.__internals.initStore();
  const file = store.file(id);
  const original = fs.readFileSync(file);
  fs.appendFileSync(file, " ".repeat(storage.MAX_FILE_BYTES + 1 - original.length));

  const unreadable = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: id });
  assert.equal(unreadable.ok, false, "an oversized pool is unknown, not empty");
  assert.match(String(unreadable.error), /could not be read/i);
  assert.ok(storedProviders().some((entry) => entry.id === id), "the provider record is retained");
  assert.equal(fs.readFileSync(file).subarray(0, original.length).equals(original), true, "the original pool bytes are untouched");

  fs.truncateSync(file, original.length);
  const keyId = addedKeys.data.added[0].id;
  const removedKey = await plugin.onPanelInvoke("keypool.removeKey", { providerId: id, keyId });
  assert.equal(removedKey.ok, true, removedKey.error);

  const originalUnlink = fs.unlinkSync;
  fs.unlinkSync = function (target, ...args) {
    if (target === file) {
      const error = new Error("simulated pool unlink failure");
      error.code = "EACCES";
      throw error;
    }
    return originalUnlink.call(this, target, ...args);
  };
  let deletionFailure;
  try {
    deletionFailure = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: id });
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(deletionFailure.ok, false, "a failed pool unlink is not reported as removal");
  assert.match(String(deletionFailure.error), /EACCES|unlink|permission/i);
  assert.ok(storedProviders().some((entry) => entry.id === id), "the provider remains available for retry");
  assert.equal(fs.existsSync(file), true, "the undeleted primary pool file remains");

  const retry = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: id });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(storedProviders().some((entry) => entry.id === id), false);
  assert.equal(fs.existsSync(file), false);
});


test("a recovered empty pool cannot be removed while quarantined credentials remain", async () => {
  const id = "quarantined-gw";
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: id, name: "Quarantined gateway", baseUrl: "https://quarantined.example/v1",
    apiStyle: "chat_completions", models: ["model"],
  });
  assert.equal(added.ok, true, added.error);
  const store = await plugin.__internals.initStore();
  const file = store.file(id);
  const empty = { version: 1, providerId: id, keys: [] };
  store.write(id, empty);
  store.write(id, empty);
  fs.writeFileSync(file, '{"version":1,"keys":[');
  const first = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: id });
  assert.equal(first.ok, false);
  assert.equal(fs.readFileSync(file, "utf8"), '{"version":1,"keys":[');
  assert.deepEqual(store.read(id), empty);
  const retry = await plugin.onPanelInvoke("keypool.removeProvider", { providerId: id });
  assert.equal(retry.ok, false);
  assert.match(String(retry.error), /quarantined/i);
  assert.ok(storedProviders().some(entry => entry.id === id));
  assert.ok(card(id));
});


test("a deleted custom record cannot be resurrected by a stale window adding keys", async () => {
  const id = "stale-window";
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: id, name: "Stale window", baseUrl: "https://stale-window.example/v1",
    apiStyle: "chat_completions", models: ["m"],
  });
  assert.equal(added.ok, true, added.error);
  const records = storedProviders();
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(records.filter(entry => entry.id !== id)));
  try {
    const reply = await plugin.onPanelInvoke("keypool.addKeys", {
      providerId: id, text: "sk-fixture-stale-window-key",
    });
    assert.equal(reply.ok, false);
    assert.match(String(reply.error), /refresh|no longer|removed/i);
    assert.equal(fs.existsSync(path.join(dataDir, id + ".json")), false);
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(records));
    plugin.__internals.syncProviders({ force: true });
  }
});

test("recovery quarantine blocks later provider writes even after the primary has been restored", async () => {
  const before = fs.readFileSync(PROVIDERS_FILE, "utf8");
  const backup = storage.backupPathFor(PROVIDERS_FILE);
  const oldBackup = fs.existsSync(backup) ? fs.readFileSync(backup) : null;
  const beforeNames = new Set(fs.readdirSync(dataDir));
  try {
    fs.writeFileSync(backup, before);
    fs.writeFileSync(PROVIDERS_FILE, "{broken");
    plugin.__internals.syncProviders({ force: true });
    assert.deepEqual(storedProviders(), JSON.parse(before));
    const reply = await plugin.onPanelInvoke("keypool.addProvider", {
      providerId: "recovery-refused", name: "Recovery refused",
      baseUrl: "https://recovery-refused.example/v1", apiStyle: "chat_completions", models: ["m"],
    });
    assert.equal(reply.ok, false);
    assert.match(String(reply.error), /repair|recovery|invalid/i);
    assert.deepEqual(storedProviders(), JSON.parse(before));
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, before);
    if (oldBackup) fs.writeFileSync(backup, oldBackup);
    else fs.rmSync(backup, { force: true });
    for (const name of fs.readdirSync(dataDir)) {
      if (!beforeNames.has(name) && name.startsWith("providers.json.corrupt-")) fs.unlinkSync(path.join(dataDir, name));
    }
    plugin.__internals.syncProviders({ force: true });
  }
});

test("disabled Settings sync reports pending publication and its successful retry", async () => {
  const id = "offline-publication";
  const saved = process.env.PI_KEYPOOL_DISABLE_SYNC;
  const originalWrite = manifestBuilder.writeManifestIfChanged;
  process.env.PI_KEYPOOL_DISABLE_SYNC = "1";
  try {
    manifestBuilder.writeManifestIfChanged = () => { throw new Error("offline write failure"); };
    const reply = await plugin.onPanelInvoke("keypool.addProvider", {
      providerId: id, name: "Offline publication", baseUrl: "https://offline-publish.example/v1",
      apiStyle: "chat_completions", models: ["m"],
    });
    assert.equal(reply.ok, false);
    const pending = plugin.__internals.syncProviders();
    assert.equal(pending.publicationPending, true);
    assert.equal(pending.needsReload, false);
    assert.match(pending.publicationError, /offline write failure/);
    manifestBuilder.writeManifestIfChanged = originalWrite;
    const retry = plugin.__internals.syncProviders();
    assert.equal(retry.publicationPending, false);
    assert.equal(retry.changed, true);
    assert.equal(retry.needsReload, true);
    assert.ok(readManifest().contributes.providers.some(entry => entry.id === id));
  } finally {
    manifestBuilder.writeManifestIfChanged = originalWrite;
    if (saved === undefined) delete process.env.PI_KEYPOOL_DISABLE_SYNC;
    else process.env.PI_KEYPOOL_DISABLE_SYNC = saved;
    plugin.__internals.syncProviders({ force: true });
  }
});


test("an endpoint edit losing a race with Settings restores the previous provider and selection", async () => {
  const id = "late-edit";
  const endpoint = "https://late-edit.example/v1";
  const claimed = "https://late-claim.example/v1";
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: id, name: "Late edit", baseUrl: endpoint,
    apiStyle: "chat_completions", models: ["old-model"],
  });
  assert.equal(added.ok, true, added.error);
  const selected = await plugin.onPanelInvoke("keypool.setModels", { providerId: id, models: ["old-model"] });
  assert.equal(selected.ok, true, selected.error);
  const originalRows = appRows;
  appRows = [...appRows, appRow("late-claim", claimed, "2026-02-12 11:00:00")];
  try {
    const reply = await plugin.onPanelInvoke("keypool.updateProvider", {
      providerId: id, baseUrl: claimed, models: ["rejected-model"],
      expectedDestination: { baseUrl: endpoint, apiStyle: "chat_completions" },
    });
    assert.equal(reply.ok, false);
    assert.match(String(reply.error), /endpoint|catalogue/i);
    assert.equal(storedProviders().find(entry => entry.id === id).baseUrl, endpoint);
    assert.deepEqual(storedOverrides().providers[id], ["old-model"]);
    assert.equal(card(id).baseUrl, endpoint);
    assert.equal(readManifest().contributes.providers.find(entry => entry.id === id).baseUrl, endpoint);
    assert.notEqual(JSON.parse(fs.readFileSync(storage.backupPathFor(PROVIDERS_FILE), "utf8")).find(entry => entry.id === id)?.baseUrl, claimed);
  } finally {
    appRows = originalRows;
    plugin.__internals.syncProviders({ force: true });
  }
});

test("name edits patch the latest provider records under the configuration locks", async () => {
  const id = "metadata-edit";
  const other = "metadata-other";
  for (const providerId of [id, other]) {
    const added = await plugin.onPanelInvoke("keypool.addProvider", {
      providerId, name: providerId, baseUrl: "https://" + providerId + ".example/v1",
      apiStyle: "chat_completions", models: ["m"],
    });
    assert.equal(added.ok, true, added.error);
  }
  const store = await plugin.__internals.initStore();
  const oldLock = store.withLocks;
  let changed = false;
  store.withLocks = (ids, fn) => {
    if (!changed && ids.includes("providers")) {
      changed = true;
      fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(storedProviders().filter(entry => entry.id !== other)));
    }
    return oldLock(ids, fn);
  };
  try {
    const reply = await plugin.onPanelInvoke("keypool.updateProvider", { providerId: id, name: "Renamed" });
    assert.equal(reply.ok, true, reply.error);
    assert.equal(changed, true);
    assert.equal(storedProviders().find(entry => entry.id === id).name, "Renamed");
    assert.equal(storedProviders().some(entry => entry.id === other), false);
  } finally {
    store.withLocks = oldLock;
  }
});

test("local configuration changes rebuild the manifest even when Settings has not changed", async () => {
  const id = "metadata-edit";
  const before = storedProviders();
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(before.map(entry => entry.id === id ? { ...entry, name: "Other window" } : entry)));
  try {
    const result = plugin.__internals.syncProviders();
    assert.equal(result.changed, true);
    assert.equal(card(id).name, "Other window");
    assert.equal(readManifest().contributes.providers.find(entry => entry.id === id).name, "Other window");
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(before));
    plugin.__internals.syncProviders({ force: true });
  }
});

test("sync reads a provider and model selection snapshot under both configuration locks", async () => {
  const store = await plugin.__internals.initStore();
  const originalRead = storage.readJsonReported;
  let reads = 0;
  storage.readJsonReported = (file, ...args) => {
    if (file === PROVIDERS_FILE || file === OVERRIDES_FILE) {
      assert.ok(fs.existsSync(PROVIDERS_FILE + ".lock"), "provider lock held");
      assert.ok(fs.existsSync(OVERRIDES_FILE + ".lock"), "model override lock held");
      reads += 1;
    }
    return originalRead(file, ...args);
  };
  try {
    plugin.__internals.syncProviders({ force: true });
    assert.ok(reads >= 2);
  } finally {
    storage.readJsonReported = originalRead;
  }
});


test("Settings ownership survives a suffixed collision and protects unidentified stored credentials", async () => {
  const row = appRow("owner-proof", "https://owner-proof.example/v1", "2026-02-12 12:00:00");
  const entry = syncLib.entryFromRow(row);
  const before = storedProviders();
  const originalRows = appRows;
  const legacy = { id: entry.id.toLowerCase(), name: "Legacy owner", baseUrl: "https://legacy-owner.example/v1", apiStyle: "chat_completions", models: ["legacy"] };
  const baseAlt = syncLib.mergeCatalogue([], [entry], { customs: [legacy] }).find(item => item.origin === "app").id;
  const unknownFile = path.join(dataDir, baseAlt + ".json");
  const oldPool = { version: 1, providerId: baseAlt, keys: [{ id: "k1", secret: "fixture-unknown-owner-key" }] };
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify([...before, legacy]));
  fs.writeFileSync(unknownFile, JSON.stringify(oldPool));
  appRows = [...originalRows, row];
  try {
    plugin.__internals.syncProviders({ force: true });
    const assigned = presets.PRESETS.find(item => item.origin === "app" && item.appProviderId === row.id);
    assert.match(assigned.id, /_2$/);
    assert.ok(!card(baseAlt));
    assert.ok(plugin.__internals.overview().sync.unassignedPoolIds.includes(baseAlt.toLowerCase()));
    const reply = await plugin.onPanelInvoke("keypool.addKey", { providerId: assigned.id, secret: "fixture-known-owner-key" });
    assert.equal(reply.ok, true, reply.error);
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(before));
    plugin.__internals.syncProviders({ force: true });
    assert.equal(presets.PRESETS.find(item => item.origin === "app" && item.appProviderId === row.id).id, assigned.id);
    assert.equal(plugin.__internals.assignKey(assigned.id).key.secret, "fixture-known-owner-key");
    assert.deepEqual(JSON.parse(fs.readFileSync(unknownFile, "utf8")), oldPool);
    const history = JSON.parse(fs.readFileSync(path.join(dataDir, "settings-pool-owners.json"), "utf8"));
    assert.ok(history.entries.some(item => item.id === assigned.id && item.identity === syncLib.settingsIdentity(entry)));
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(before));
    appRows = originalRows;
    plugin.__internals.syncProviders({ force: true });
  }
});


test("damaged custom-provider configuration cannot turn an orphan into a Settings credential", async () => {
  const row = appRow("unidentified-legacy", "https://unidentified-settings.example/v1", "2026-02-12 13:00:00");
  const entry = syncLib.entryFromRow(row);
  const before = fs.readFileSync(PROVIDERS_FILE);
  const backup = storage.backupPathFor(PROVIDERS_FILE);
  const oldBackup = fs.existsSync(backup) ? fs.readFileSync(backup) : null;
  const oldNames = new Set(fs.readdirSync(dataDir));
  const unknownFile = path.join(dataDir, entry.id + ".json");
  const unknown = { version: 1, providerId: entry.id, keys: [{ id: "k1", secret: "fixture-unknown-legacy-owner" }] };
  const originalRows = appRows;
  fs.rmSync(backup, { force: true });
  fs.writeFileSync(PROVIDERS_FILE, "{broken");
  fs.writeFileSync(unknownFile, JSON.stringify(unknown));
  appRows = [...appRows, row];
  try {
    plugin.__internals.syncProviders({ force: true });
    const assigned = presets.PRESETS.find(item => item.appProviderId === row.id);
    assert.ok(assigned);
    assert.notEqual(assigned.id.toLowerCase(), entry.id.toLowerCase());
    assert.equal(card(entry.id), null);
    assert.throws(() => plugin.__internals.assignKey(assigned.id), /no keys/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(unknownFile, "utf8")), unknown);
    assert.ok(plugin.__internals.overview().sync.unassignedPoolIds.includes(entry.id.toLowerCase()));
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, before);
    if (oldBackup) fs.writeFileSync(backup, oldBackup);
    else fs.rmSync(backup, { force: true });
    for (const name of fs.readdirSync(dataDir)) {
      if (!oldNames.has(name) && name.startsWith("providers.json.corrupt-")) fs.unlinkSync(path.join(dataDir, name));
    }
    fs.rmSync(unknownFile, { force: true });
    appRows = originalRows;
    plugin.__internals.syncProviders({ force: true });
  }
});

// These tests run after the shared gateway has been removed by the removal
// suite. Give each regression its own real provider and credential.
async function createRegressionProvider(id) {
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: id, name: id, baseUrl: `https://${id}.example/v1`,
    apiStyle: "chat_completions", models: ["fixture-model"],
  });
  assert.equal(added.ok, true, added.error);
  const key = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: id, secret: `fixture-secret-${id}`,
  });
  assert.equal(key.ok, true, key.error);
}

test("a missing provider primary restored from backup blocks custom credentials until acknowledged", async () => {
  const id = "missing-primary-fixture";
  await createRegressionProvider(id);
  const primary = fs.readFileSync(PROVIDERS_FILE);
  const backup = storage.backupPathFor(PROVIDERS_FILE);
  const oldBackup = fs.existsSync(backup) ? fs.readFileSync(backup) : null;
  const marker = PROVIDERS_FILE + ".recovery-pending";
  const oldRecords = JSON.parse(primary).map(record => record.id === id
    ? { ...record, baseUrl: "https://previous-gateway.example/v1" } : record);
  try {
    fs.writeFileSync(backup, JSON.stringify(oldRecords));
    fs.unlinkSync(PROVIDERS_FILE);
    plugin.__internals.syncProviders({ force: true });
    assert.equal(fs.existsSync(marker), true);
    assert.equal(storedProviders().find(record => record.id === id).baseUrl, "https://previous-gateway.example/v1");
    plugin.__internals.syncProviders({ force: true });
    assert.throws(() => plugin.__internals.assignKey(id), /recovery/i);
    lastRequest = null;
    const reply = await plugin.onPanelInvoke("keypool.listModels", { providerId: id });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, "provider_recovery");
    assert.equal(lastRequest, null, "no key reached the restored destination");
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, primary);
    if (oldBackup) fs.writeFileSync(backup, oldBackup);
    else fs.rmSync(backup, { force: true });
    fs.rmSync(marker, { force: true });
    plugin.__internals.syncProviders({ force: true });
  }
  assert.ok(plugin.__internals.assignKey(id).key);
});

test("model discovery distinguishes a refused ownership read from an empty pool", async () => {
  const id = "refused-read-fixture";
  await createRegressionProvider(id);
  const primary = fs.readFileSync(PROVIDERS_FILE);
  try {
    fs.writeFileSync(PROVIDERS_FILE, JSON.stringify(JSON.parse(primary).filter(record => record.id !== id)));
    lastRequest = null;
    const reply = await plugin.onPanelInvoke("keypool.listModels", { providerId: id });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, "provider_recovery");
    assert.equal(lastRequest, null);
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, primary);
    plugin.__internals.syncProviders({ force: true });
  }
});

test("destination changes reject stale or missing confirmation while name-only edits preserve the latest endpoint", async () => {
  const id = "destination-confirm-fixture";
  await createRegressionProvider(id);
  const record = storedProviders().find(entry => entry.id === id);
  const before = fs.readFileSync(PROVIDERS_FILE);
  const oldDestination = { baseUrl: record.baseUrl, apiStyle: record.apiStyle };
  const next = "https://new-destination.example/v1";
  try {
    const first = await plugin.onPanelInvoke("keypool.updateProvider", {
      providerId: id, baseUrl: next, expectedDestination: oldDestination,
    });
    assert.equal(first.ok, true, first.error);
    const stale = await plugin.onPanelInvoke("keypool.updateProvider", {
      providerId: id, apiStyle: "responses", expectedDestination: oldDestination,
    });
    assert.equal(stale.ok, false);
    assert.match(String(stale.error), /refresh/i);
    const missing = await plugin.onPanelInvoke("keypool.updateProvider", { providerId: id, baseUrl: oldDestination.baseUrl });
    assert.equal(missing.ok, false);
    const rename = await plugin.onPanelInvoke("keypool.updateProvider", { providerId: id, name: "Renamed safely" });
    assert.equal(rename.ok, true, rename.error);
    assert.equal(storedProviders().find(entry => entry.id === id).baseUrl, next);
  } finally {
    fs.writeFileSync(PROVIDERS_FILE, before);
    plugin.__internals.syncProviders({ force: true });
  }
});

test("a full verified migration retries on an unchanged catalogue after capacity becomes available", () => {
  const ledger = path.join(dataDir, "settings-pool-owners.json");
  const before = fs.readFileSync(ledger);
  const oldRows = appRows;
  const row = appRow("migration-retry", "https://migration-retry.example/v1", "2026-02-12 14:00:00");
  const identity = syncLib.settingsIdentity(syncLib.entryFromRow(row));
  const source = "p_migrationold";
  const target = "p_migrationretry";
  const sourceFile = path.join(dataDir, source + ".json");
  const targetFile = path.join(dataDir, target + ".json");
  const keys = Array.from({ length: 50 }, (_, i) => ({
    id: "k" + (i + 1), secret: "fixture-target-key-" + i, enabled: true, createdAt: 100 + i,
  }));
  const orphan = { id: "k1", secret: "fixture-migration-source", enabled: true, createdAt: 1 };
  const targetDoc = { version: 1, providerId: target, keys };
  const realNow = Date.now;
  let now = realNow();
  try {
    fs.writeFileSync(ledger, JSON.stringify({ version: 1, entries: [
      ...JSON.parse(before).entries, { id: source, identity }, { id: target, identity },
    ] }));
    fs.writeFileSync(sourceFile, JSON.stringify({ version: 1, providerId: source, keys: [orphan] }));
    fs.writeFileSync(targetFile, JSON.stringify(targetDoc));
    appRows = [...oldRows, row];
    Date.now = () => now;
    const first = plugin.__internals.syncProviders({ force: true });
    assert.equal(first.adopted, 0);
    assert.equal(fs.existsSync(sourceFile), true);
    fs.writeFileSync(targetFile, JSON.stringify({ ...targetDoc, keys: keys.slice(1) }));
    assert.equal(plugin.__internals.syncProviders().adopted, 0, "polls do not retry immediately");
    assert.equal(fs.existsSync(sourceFile), true);
    now += 60_000;
    const retry = plugin.__internals.syncProviders();
    assert.equal(retry.rebuilt, false);
    assert.equal(retry.adopted, 1);
    assert.equal(fs.existsSync(sourceFile), false);
    assert.ok(JSON.parse(fs.readFileSync(targetFile, "utf8")).keys.some(key => key.secret === orphan.secret));
  } finally {
    Date.now = realNow;
    appRows = oldRows;
    fs.writeFileSync(ledger, before);
    for (const file of [sourceFile, targetFile]) {
      fs.rmSync(file, { force: true });
      fs.rmSync(file + ".bak", { force: true });
    }
    plugin.__internals.syncProviders({ force: true });
  }
});
