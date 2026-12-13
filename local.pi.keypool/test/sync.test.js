"use strict";

/**
 * Sync + manifest building, offline.
 *
 * These are the rules that keep the pool following your provider list: what
 * counts as a poolable provider, how an app provider id becomes a stable pool id,
 * how a synced entry wins over a curated one, and that rewriting the manifest is a
 * no-op when nothing changed (so a sync cannot trigger a reload loop).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sync = require("../lib/sync");
const builder = require("../tools/build-manifest");
const presets = require("../lib/presets");

const VERBOO = {
  id: "d86ea8b8-4ddb-4a24-9176-03e04106d7c5",
  name: "verboo",
  vendor_key: "custom",
  api_style: "chat_completions",
  base_url: "https://code.verboo.ai/router/v1",
  enabled: 1,
  owner_plugin_id: null,
  config_json: JSON.stringify({
    models: [
      { id: "deepseek-v4.1-flash-1017", contextWindow: 1_048_576, maxTokens: 393_216 },
      { id: "mimo-v2.6-flash", contextWindow: 1_048_576, maxTokens: 131_072 },
    ],
  }),
};

/* ------------------------------------------------------------------- ids */

test("base URLs compare ignoring case and trailing slashes", () => {
  assert.equal(sync.normalizeBaseUrl("https://API.Example.com/v1/"), "https://api.example.com/v1");
  assert.equal(sync.normalizeBaseUrl(""), "");
});

test("a pool id comes from the app provider id, not its name", () => {
  const id = sync.poolIdForRow(VERBOO);
  assert.match(id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, "must satisfy the host's provider id rule");
  assert.equal(id, "p_d86ea8b84ddb4a24917603e04106d7c5");
  // Renaming the provider in Settings must not move its keys.
  assert.equal(sync.poolIdForRow({ ...VERBOO, name: "renamed" }), id);
  assert.equal(sync.poolIdForRow({ id: "" }), null);
});

/* ---------------------------------------------------------------- entries */

test("a configured custom provider becomes a pool entry", () => {
  const entry = sync.entryFromRow(VERBOO);
  assert.equal(entry.baseUrl, "https://code.verboo.ai/router/v1");
  assert.equal(entry.apiStyle, "chat_completions");
  assert.equal(entry.name, "verboo key pool");
  assert.equal(entry.origin, "app");
  assert.equal(entry.models.length, 2);
  assert.deepEqual(entry.models[0], {
    id: "deepseek-v4.1-flash-1017",
    contextWindow: 1_048_576,
    maxTokens: 393_216,
  });
});

test("unusable rows are skipped rather than guessed at", () => {
  assert.equal(sync.entryFromRow({ ...VERBOO, enabled: 0 }), null, "disabled");
  assert.equal(sync.entryFromRow({ ...VERBOO, owner_plugin_id: "local.pi.keypool" }), null, "our own row");
  assert.equal(sync.entryFromRow({ ...VERBOO, base_url: "" }), null, "no endpoint");
  assert.equal(sync.entryFromRow({ ...VERBOO, base_url: "ftp://x" }), null, "not http");
  assert.equal(sync.entryFromRow({ ...VERBOO, config_json: "{}" }), null, "no models");
  assert.equal(sync.entryFromRow(null), null);
});

test("models are capped, deduped and defaulted", () => {
  const many = {
    models: [
      { id: "junk", contextWindow: -1, maxTokens: 0 },
      { id: "" },
      ...Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, contextWindow: 1_000, maxTokens: 100 })),
      { id: "m0", contextWindow: 1_000, maxTokens: 100 },
    ],
  };
  const models = sync.modelsForRow({ config_json: JSON.stringify(many) });
  assert.equal(models.length, sync.MAX_SYNCED_MODELS);
  assert.equal(new Set(models.map((model) => model.id)).size, models.length, "no duplicates");
  const junk = models.find((model) => model.id === "junk");
  assert.ok(junk && junk.contextWindow > 0 && junk.maxTokens > 0, "invalid limits fall back to defaults");
  assert.equal(models.some((model) => model.id === ""), false, "empty ids are dropped");
});

test("a broken config_json yields no models instead of throwing", () => {
  assert.deepEqual(sync.modelsForRow({ config_json: "not json" }), []);
  assert.deepEqual(sync.modelsForRow({}), []);
  assert.deepEqual(sync.modelsForRow(null), []);
});

/* ------------------------------------------------------------------ merge */

test("a synced provider takes over the curated entry, keeping its id", () => {
  const curated = [
    { id: "openrouter", name: "OpenRouter key pool", baseUrl: "https://openrouter.ai/api/v1", models: [] },
  ];
  const synced = [
    { id: "p_x", name: "openRouter key pool", baseUrl: "https://openrouter.ai/api/v1/", models: [{ id: "real" }] },
  ];
  const merged = sync.mergeCatalogue(curated, synced);
  assert.equal(merged.length, 1, "one card per endpoint, never two");
  assert.equal(merged[0].id, "openrouter", "the endpoint-derived id never moves");
  assert.equal(merged[0].baseUrl, "https://openrouter.ai/api/v1/", "the app's endpoint wins");
  assert.equal(merged[0].models[0].id, "real");
});

test("the card id stays put when the app's provider appears and disappears", () => {
  // The churn that stranded keys, host rows and a stored credential: the card moved
  // from the curated id to p_<appProviderId> and back as the app row came and went.
  const curated = [{ id: "openrouter", baseUrl: "https://openrouter.ai/api/v1", models: [] }];
  const synced = [{ id: "p_ac4c", baseUrl: "https://openrouter.ai/api/v1", models: [{ id: "m" }] }];
  const withRow = sync.mergeCatalogue(curated, synced);
  const withoutRow = sync.mergeCatalogue(curated, []);
  assert.equal(withRow[0].id, "openrouter");
  assert.equal(withoutRow[0].id, "openrouter");
});

test("an endpoint the catalogue does not know keeps the app-derived id", () => {
  const curated = [{ id: "openai", baseUrl: "https://api.openai.com/v1", models: [] }];
  const merged = sync.mergeCatalogue(curated, [sync.entryFromRow(VERBOO)]);
  assert.equal(merged[0].id, "p_d86ea8b84ddb4a24917603e04106d7c5");
});

test("a synced row keeps the curated models for its endpoint", () => {
  // The live case: the app's own OpenRouter row carried a single stealth preview
  // model, and replacing the curated list with it left the pool one model to offer.
  const curated = [
    {
      id: "openrouter",
      name: "OpenRouter key pool",
      baseUrl: "https://openrouter.ai/api/v1",
      models: [{ id: "openai/gpt-4o" }, { id: "anthropic/claude-3.7-sonnet" }],
    },
  ];
  const synced = [
    {
      id: "p_ac4c",
      name: "OpenRouter key pool",
      baseUrl: "https://openrouter.ai/api/v1",
      models: [{ id: "stealth/tinsel-alpha" }],
    },
  ];
  const merged = sync.mergeCatalogue(curated, synced);
  assert.equal(merged.length, 1, "still one card per endpoint");
  assert.equal(merged[0].id, "openrouter", "the endpoint-derived id, not the app row's");
  assert.deepEqual(
    merged[0].models.map((model) => model.id),
    ["openai/gpt-4o", "anthropic/claude-3.7-sonnet", "stealth/tinsel-alpha"],
    "curated models first, the app's own binding kept after them",
  );
});

test("a model bound only in the app survives the merge exactly once", () => {
  const curated = [{ id: "openai", baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-5" }] }];
  const synced = [
    { id: "p_o", baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-5" }, { id: "gpt-4.1" }] },
  ];
  const [merged] = sync.mergeCatalogue(curated, synced);
  assert.deepEqual(merged.models.map((model) => model.id), ["gpt-5", "gpt-4.1"]);
});

test("the merged model list is bounded", () => {
  const curated = [
    {
      id: "openai",
      baseUrl: "https://api.openai.com/v1",
      models: Array.from({ length: sync.MAX_MERGED_MODELS + 6 }, (_, index) => ({ id: `curated-${index}` })),
    },
  ];
  const synced = [{ id: "p_o", baseUrl: "https://api.openai.com/v1", models: [{ id: "app-only" }] }];
  const [merged] = sync.mergeCatalogue(curated, synced);
  assert.equal(merged.models.length, sync.MAX_MERGED_MODELS);
});

test("unmatched curated entries survive the merge", () => {
  const curated = [
    { id: "openai", baseUrl: "https://api.openai.com/v1", models: [] },
    { id: "groq", baseUrl: "https://api.groq.com/openai/v1", models: [] },
  ];
  const merged = sync.mergeCatalogue(curated, [sync.entryFromRow(VERBOO)]);
  assert.deepEqual(
    merged.map((entry) => entry.id),
    ["p_d86ea8b84ddb4a24917603e04106d7c5", "openai", "groq"],
    "synced entries come first so configured pools lead the list",
  );
});

test("two app providers on the same endpoint do not duplicate a card", () => {
  const a = sync.entryFromRow(VERBOO);
  const b = sync.entryFromRow({ ...VERBOO, id: "other-uuid", name: "verboo 2" });
  const merged = sync.mergeCatalogue([], [a, b]);
  assert.equal(merged.length, 1);
});

/* -------------------------------------------------------- manifest builder */

test("provider declarations match what the host expects", () => {
  const declarations = sync.providerDeclarations([sync.entryFromRow(VERBOO)]);
  const provider = declarations[0];
  assert.equal(provider.authKind, "oauth");
  assert.deepEqual(provider.oauth, { loginLabel: "Connect key pool" });
  assert.match(provider.id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
  assert.ok(provider.description.length <= 280, `description is ${provider.description.length} chars`);
  assert.ok(provider.models.every((model) => model.contextWindow > 0 && model.maxTokens > 0));
});

test("the built manifest passes the host's title rule (plain strings)", () => {
  const manifest = builder.buildManifest(sync.providerDeclarations([sync.entryFromRow(VERBOO)]));
  assert.equal(typeof manifest.ui.title, "string");
  assert.equal(typeof manifest.contributes.views[0].title, "string");
  assert.equal(manifest.contributes.views[0].placement, "workPanel");
  assert.ok(manifest.permissions.includes("provider.oauth"));
  // Same rule the CJK strip broke: no localized object without both locales.
  const offenders = [];
  const walk = (node, parentKey) => {
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, parentKey));
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (parentKey === "i18n") continue;
      if (value && typeof value === "object" && !Array.isArray(value) && typeof value.en === "string" && !("zh-CN" in value)) {
        offenders.push(key);
        continue;
      }
      walk(value, key);
    }
  };
  walk(manifest, null);
  assert.deepEqual(offenders, []);
});

test("rewriting the manifest only happens when the provider block changed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-manifest-"));
  try {
    const providers = sync.providerDeclarations([sync.entryFromRow(VERBOO)]);
    const first = builder.writeManifestIfChanged(dir, providers);
    assert.equal(first.changed, true, "first write");
    const second = builder.writeManifestIfChanged(dir, providers);
    assert.equal(second.changed, false, "no write, so no reload loop");
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    assert.equal(onDisk.contributes.providers.length, 1);
    const third = builder.writeManifestIfChanged(dir, [
      ...providers,
      sync.providerDeclarations([sync.entryFromRow({ ...VERBOO, id: "second", name: "second" })])[0],
    ]);
    assert.equal(third.changed, true, "a new provider rewrites");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------- the catalogue */

test("the curated catalogue is well formed", () => {
  const curated = presets.curatedEntries();
  assert.ok(curated.length > 0);
  const ids = new Set();
  for (const entry of curated) {
    assert.match(entry.id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, `bad id: ${entry.id}`);
    assert.ok(!ids.has(entry.id), `duplicate id: ${entry.id}`);
    ids.add(entry.id);
    assert.match(entry.baseUrl, /^https:\/\//, `${entry.id} needs an https endpoint`);
    assert.ok(Array.isArray(entry.models) && entry.models.length > 0, `${entry.id} needs models`);
    assert.ok(
      entry.models.every((model) => Number.isInteger(model.contextWindow) && model.contextWindow > 0),
      `${entry.id} models need a real context window`,
    );
  }
});

test("setSynced rebuilds the live list in place, keeping its identity", () => {
  const reference = presets.PRESETS;
  const curatedCount = presets.curatedEntries().length;
  try {
    presets.setSynced([sync.entryFromRow(VERBOO)]);
    assert.equal(presets.PRESETS, reference, "callers hold this reference");
    assert.equal(presets.PRESETS.length, curatedCount + 1);
    assert.ok(presets.hasPreset("p_d86ea8b84ddb4a24917603e04106d7c5"));
  } finally {
    presets.setSynced([]);
  }
  assert.equal(presets.PRESETS.length, curatedCount, "and it can be reset");
  assert.equal(presets.hasPreset("p_d86ea8b84ddb4a24917603e04106d7c5"), false);
});
/* ------------------------------------------------- "no keys" vs "app key" */

test("key presence is carried as a flag, never as the key", () => {
  const withKey = sync.entryFromRow({ ...VERBOO, has_secret: 1 });
  assert.equal(withKey.appHasKey, true);
  const withoutKey = sync.entryFromRow({ ...VERBOO, has_secret: 0 });
  assert.equal(withoutKey.appHasKey, false);
  // A row without the column at all (older database) must not claim a key.
  assert.equal(sync.entryFromRow({ ...VERBOO }).appHasKey, false);
  // Nothing secret-looking may ride along on the entry.
  const serialized = JSON.stringify(withKey);
  assert.equal(/secret_ref|accessToken|refreshToken|password/i.test(serialized), false);
});

test("configuredOnly mirrors the app instead of offering unused starter pools", () => {
  const curated = [{ id: "openai", name: "OpenAI key pool", baseUrl: "https://api.openai.com/v1" }];
  const synced = [sync.entryFromRow({ ...VERBOO, has_secret: 1 })];

  const mirrored = sync.mergeCatalogue(curated, synced, { configuredOnly: true });
  assert.deepEqual(mirrored.map((entry) => entry.id), [synced[0].id]);

  // With nothing configured there is nothing to mirror: keep the starter set.
  const fallback = sync.mergeCatalogue(curated, [], { configuredOnly: true });
  assert.deepEqual(fallback.map((entry) => entry.id), ["openai"]);

  // Without the option, the curated set survives as before.
  const additive = sync.mergeCatalogue(curated, synced);
  assert.deepEqual(additive.map((entry) => entry.id), [synced[0].id, "openai"]);
});

test("every skipped row comes back with a reason", () => {
  assert.equal(sync.skipReason({ ...VERBOO, enabled: 0 }), "disabled in PI-Desktop");
  assert.equal(sync.skipReason({ ...VERBOO, owner_plugin_id: "local.pi.keypool" }), "owned by local.pi.keypool");
  assert.equal(sync.skipReason({ ...VERBOO, base_url: "" }), "no base URL");
  assert.equal(sync.skipReason({ ...VERBOO, id: "!!!" }), "unusable provider id");
  assert.equal(sync.skipReason({ ...VERBOO, config_json: "{}" }), "no models bound");
  assert.equal(sync.skipReason(VERBOO), null);

  const skipped = sync.skippedRows([VERBOO, { ...VERBOO, id: "x", enabled: 0, name: "paused" }]);
  assert.deepEqual(skipped, [{ name: "paused", reason: "disabled in PI-Desktop" }]);
});

test("a real provider table is read read-only, with presence only", () => {
  const { DatabaseSync } = require("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-db-"));
  const dbPath = path.join(dir, "pi.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(
    `CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, vendor_key TEXT, api_style TEXT,
       enabled INTEGER, owner_plugin_id TEXT, config_json TEXT, base_url TEXT, secret_ref TEXT,
       updated_at TEXT)`,
  );
  db.prepare(`INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    VERBOO.id,
    "tokenrouter",
    "custom",
    "chat_completions",
    1,
    null,
    VERBOO.config_json,
    "https://api.tokenrouter.com/v1",
    "secrets://app/tokenrouter",
    "2026-02-11 09:00:00",
  );
  db.close();

  const { rows, error } = sync.readAppProviders(dbPath);
  assert.equal(error, null);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].has_secret, 1);

  const entry = sync.entryFromRow(rows[0]);
  assert.equal(entry.appHasKey, true);
  // The secret reference is not part of the SELECT, so it cannot leak upward.
  assert.equal(JSON.stringify(entry).includes("secrets://"), false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("only a plugin row that holds a credential counts as connected", () => {
  const rows = [
    { id: "plugin:local.pi.keypool:openrouter", owner_plugin_id: "local.pi.keypool", has_secret: 1 },
    { id: "plugin:local.pi.keypool:openai", owner_plugin_id: "local.pi.keypool", has_secret: 0 },
    { id: "ac4c515d-320f-42f0-a278-8568f101dd43", owner_plugin_id: null, has_secret: 1 },
    { id: "plugin:other.plugin:thing", owner_plugin_id: "other.plugin", has_secret: 1 },
    { id: "plugin:local.pi.keypool:", owner_plugin_id: "local.pi.keypool", has_secret: 1 },
    null,
  ];
  const ids = sync.connectedPoolIds(rows);
  assert.deepEqual([...ids], ["openrouter"], "a native provider with a key is not one of our pools");
});

/* --------------------------------------------- the live NVIDIA case, end to end */

/**
 * Exactly what was configured on the machine that reported the bug: the app holds
 * an NVIDIA provider on the endpoint the plugin already declares, with three models
 * the curated six do not include.
 */
const NVIDIA = {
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

test("six curated NVIDIA models plus three from Settings make one nine-model card", () => {
  const curated = presets.getPreset("nvidia");
  assert.ok(curated, "the catalogue declares this endpoint");
  assert.equal(curated.models.length, 6, "the curated set the user could select");

  const entry = sync.entryFromRow(NVIDIA);
  assert.equal(entry.models.length, 3);
  const merged = sync.mergeCatalogue([curated], [entry]);

  assert.equal(merged.length, 1, "one card for one endpoint");
  assert.equal(merged[0].id, "nvidia", "the curated id, so existing keys stay reachable");
  assert.equal(merged[0].models.length, 9);
  assert.ok(
    merged[0].models.some((model) => model.id === "moonshotai/kimi-k3.1-pro"),
    "the model the user could not select",
  );
  assert.deepEqual(
    merged[0].models.slice(0, 6).map((model) => model.id),
    curated.models.map((model) => model.id),
    "curated models first, the app's bindings after them",
  );
  assert.equal(sync.countAppOnlyModels([curated], [entry]), 3, "three models came from the merge");
});

/* --------------------------------------------------- change detection, cheaply */

test("the table fingerprint covers ids, updated_at and model count", () => {
  const row = { id: "a", updated_at: "t1", config_json: JSON.stringify({ models: [{ id: "m1" }] }) };
  const fingerprint = sync.providerFingerprint([row], null);
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(sync.providerFingerprint([row], null), fingerprint, "stable for the same table");

  assert.notEqual(
    sync.providerFingerprint([{ ...row, updated_at: "t2" }], null),
    fingerprint,
    "an edited row re-syncs",
  );
  assert.notEqual(
    sync.providerFingerprint([{ ...row, config_json: JSON.stringify({ models: [{ id: "m1" }, { id: "m2" }] }) }], null),
    fingerprint,
    "a model added in Settings re-syncs",
  );
  assert.notEqual(
    sync.providerFingerprint([{ ...row, id: "b" }], null),
    fingerprint,
    "a new provider re-syncs",
  );

  const two = [
    { id: "a", updated_at: "t1", config_json: "{}" },
    { id: "b", updated_at: "t2", config_json: "{}" },
  ];
  assert.equal(
    sync.providerFingerprint(two, null),
    sync.providerFingerprint([...two].reverse(), null),
    "row order is not a change: a SELECT has no order unless asked for one",
  );
});

test("syncing an unchanged provider table does no work at all", () => {
  const plugin = require("../main");
  const realRead = sync.readAppProviders;
  const realWrite = builder.writeManifestIfChanged;
  const rows = [{ ...VERBOO }];
  let writes = 0;
  try {
    sync.readAppProviders = () => ({ rows, error: null });
    builder.writeManifestIfChanged = () => {
      writes += 1;
      return { changed: false, providers: [] };
    };
    presets.setSynced([]);

    const first = plugin.__internals.syncProviders({ force: true });
    assert.equal(writes, 1, "a forced sync rebuilds the catalogue");
    assert.match(first.fingerprint, /^[0-9a-f]{32}$/);

    const second = plugin.__internals.syncProviders();
    assert.equal(second.changed, false);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(writes, 1, "the unchanged table never reached writeManifestIfChanged");
  } finally {
    sync.readAppProviders = realRead;
    builder.writeManifestIfChanged = realWrite;
    presets.setSynced([]);
  }
});

test("custom and Settings provider IDs stay in separate namespaces", () => {
  const custom = {
    id: "p_settings1",
    name: "Custom gateway",
    baseUrl: "https://custom-settings.example/v1",
    apiStyle: "chat_completions",
    models: [{ id: "custom-model" }],
    origin: "custom",
  };
  const app = sync.entryFromRow({
    ...VERBOO,
    id: "settings-1",
    name: "Settings gateway",
    base_url: "https://settings.example/v1",
    config_json: JSON.stringify({ models: [{ id: "settings-model" }] }),
  });

  const merged = sync.mergeCatalogue([], [app], { customs: [custom] });
  const customEntry = merged.find((entry) => entry.id === "p_settings1");
  const settingsEntry = merged.find((entry) => entry.origin === "app");

  assert.ok(customEntry, "the existing custom pool ID remains intact");
  assert.ok(settingsEntry, "the Settings provider remains available");
  assert.notEqual(settingsEntry.id, customEntry.id, "the providers never share a pool ID");
  assert.match(settingsEntry.id, /^p_app_/, "a colliding Settings ID moves into its own namespace");
  assert.equal(new Set(merged.map((entry) => entry.id)).size, merged.length);
  const declarations = sync.providerDeclarations(merged);
  assert.equal(new Set(declarations.map((entry) => entry.id)).size, declarations.length);
});

test("operator models are retained before curated supplements up to the add limit", () => {
  const operatorModels = Array.from({ length: 25 }, (_, index) => ({ id: `operator-model-${index}` }));
  const curated = [{
    id: "curated",
    baseUrl: "https://many-models.example/v1",
    models: [{ id: "curated-supplement" }],
  }];
  const custom = {
    id: "custom-many",
    baseUrl: "https://many-models.example/v1",
    models: operatorModels,
    origin: "custom",
  };

  const [merged] = sync.mergeCatalogue(curated, [], { customs: [custom] });
  assert.deepEqual(
    merged.models.slice(0, operatorModels.length).map((model) => model.id),
    operatorModels.map((model) => model.id),
  );
  assert.equal(merged.models.length, 26);
  assert.equal(merged.models[25].id, "curated-supplement");
});

test("provider declarations refuse duplicate IDs rather than sharing a pool", () => {
  const duplicate = [
    { id: "same", baseUrl: "https://one.example/v1", name: "One" },
    { id: "same", baseUrl: "https://two.example/v1", name: "Two" },
  ];
  assert.throws(() => sync.providerDeclarations(duplicate), /duplicate provider id/i);
});

test("base URLs reject query strings and fragments before path appending", () => {
  assert.match(sync.baseUrlProblem("https://gateway.example/v1?region=us"), /query or fragment/i);
  assert.match(sync.baseUrlProblem("https://gateway.example/v1#models"), /query or fragment/i);
  assert.equal(sync.baseUrlProblem("https://gateway.example/v1"), null);
});


test("legacy collision alternatives stay stable and IDs are unique ignoring case", () => {
  const custom = {
    id: "p_settings1", origin: "custom", name: "Custom",
    baseUrl: "https://custom.example/v1", models: [],
  };
  const app = sync.entryFromRow({ ...VERBOO, id: "Settings-1", base_url: "https://settings.example/v1" });
  const first = sync.mergeCatalogue([], [app], { customs: [custom] });
  const alternative = first.find(entry => entry.origin === "app").id;
  assert.match(alternative, /^p_app_/);
  assert.notEqual(alternative.toLowerCase(), custom.id);
  const second = sync.mergeCatalogue([], [app], { owners: [{ id: alternative, identity: sync.settingsIdentity(app) }] });
  assert.equal(second[0].id, alternative, "removing the legacy collision must not strand the app pool");
  assert.throws(() => sync.providerDeclarations([custom, { ...app, id: "P_SETTINGS1" }]), /duplicate provider id/i);
});

test("two distinct Settings rows with the same derived ID receive distinct stable IDs", () => {
  const a = sync.entryFromRow({ ...VERBOO, id: "a-b", base_url: "https://one.example/v1" });
  const b = sync.entryFromRow({ ...VERBOO, id: "ab", base_url: "https://two.example/v1" });
  const first = sync.mergeCatalogue([], [a, b]);
  const reversed = sync.mergeCatalogue([], [b, a]);
  assert.equal(first.length, 2);
  assert.equal(new Set(first.map(entry => entry.id.toLowerCase())).size, 2);
  for (const entry of first) {
    assert.match(entry.id, /^p_app_/);
    assert.equal(reversed.find(other => other.baseUrl === entry.baseUrl).id, entry.id);
  }
});


test("a suffixed Settings ID survives removal of the legacy collision, while unknown files stay reserved", () => {
  const app = sync.entryFromRow({ ...VERBOO, id: "settings-owner", base_url: "https://owner.example/v1" });
  const custom = { id: app.id, origin: "custom", name: "Legacy", baseUrl: "https://legacy.example/v1", models: [] };
  const alternative = sync.mergeCatalogue([], [app], { customs: [custom] }).find(entry => entry.origin === "app").id;
  const occupied = sync.mergeCatalogue([], [app], { customs: [custom], reservedIds: [alternative] }).find(entry => entry.origin === "app").id;
  assert.match(occupied, /_2$/);
  const owners = [{ id: occupied, identity: sync.settingsIdentity(app) }];
  assert.equal(sync.mergeCatalogue([], [app], { owners })[0].id, occupied);
  const other = sync.entryFromRow({ ...VERBOO, id: "settings-owner", base_url: "https://other.example/v1" });
  assert.notEqual(sync.mergeCatalogue([], [other], { owners, reservedIds: [app.id, alternative] })[0].id, occupied);
  assert.notEqual(sync.mergeCatalogue([], [app], { reservedIds: [app.id] })[0].id, app.id);
});

test("endpoint identity folds only the scheme and hostname, preserving curated ownership", () => {
  const curated = { id: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiStyle: "chat_completions", models: [] };
  const row = { ...curated, id: "p_settings", appProviderId: "settings", origin: "app", baseUrl: "HTTPS://OPENROUTER.AI/api/v1/" };
  assert.equal(sync.endpointIdentity(row), sync.endpointIdentity(curated));
  assert.equal(sync.mergeCatalogue([curated], [row])[0].id, "openrouter");
  assert.notEqual(sync.endpointIdentity({ ...row, baseUrl: "https://openrouter.ai/API/v1" }), sync.endpointIdentity(curated));
  assert.notEqual(sync.endpointIdentity({ ...row, apiStyle: "responses" }), sync.endpointIdentity(curated));
  assert.notEqual(sync.normalizeBaseUrl("https://openrouter.ai/API/v1"), sync.normalizeBaseUrl(curated.baseUrl));
});

test("duplicate Settings endpoints retain their established credential owner regardless of row order", () => {
  const established = { ...sync.entryFromRow(VERBOO), origin: "app" };
  const other = { ...established, id: "p_duplicate", appProviderId: "duplicate" };
  const owners = [{ id: established.id, identity: sync.settingsIdentity(established) }];
  for (const entries of [[other, established], [established, other]]) {
    const merged = sync.mergeCatalogue([], entries, { owners });
    assert.equal(merged.length, 1);
    assert.equal(merged[0].appProviderId, established.appProviderId);
    assert.equal(merged[0].id, established.id);
  }
  const unowned = sync.mergeCatalogue([], [other, established]);
  assert.equal(unowned[0].appProviderId, other.appProviderId);
});
