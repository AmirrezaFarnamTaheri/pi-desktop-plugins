"use strict";

/**
 * Providers added from the Key Pool panel itself.
 *
 * The panel can now add a provider the app has never heard of: an id, a name, a
 * base URL, an API style and a model list, sent through `keypool.addProvider`.
 * The trap is the poll: `overview()` re-syncs on every call, `syncProviders`
 * rebuilds the catalogue from *the app's provider table* and `presets.setSynced`
 * replaces the whole list. A provider that only lives in a pool file is therefore
 * dropped two seconds after the panel showed it — the card vanishes and the keys
 * under it become unreachable. So a custom provider has to be a third input to
 * the merge (`origin: "custom"`), and it has to reach the manifest a restart
 * reads.
 *
 * Nothing here reads the real app database or writes the shipped manifest: the
 * provider table is stubbed and the manifest goes to a temp directory.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-custom-manifest-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-custom-data-"));
// Read at call time, so this keeps every write out of the repository.
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;

const syncLib = require("../lib/sync");
const presets = require("../lib/presets");
const realReadAppProviders = syncLib.readAppProviders;

/** The app's provider table, as `sync.readAppProviders` reports it. */
let appRows = [];
syncLib.readAppProviders = () => ({ rows: appRows, error: null });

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
    async fetch() {
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");

const PROVIDERS_FILE = path.join(dataDir, "providers.json");

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(manifestDir, "manifest.json"), "utf8"));
}

/** The card the panel renders for one pool. */
function card(providerId) {
  const view = plugin.__internals.overview();
  return view.providers.find((provider) => provider.providerId === providerId) || null;
}

function stored() {
  try {
    return JSON.parse(fs.readFileSync(PROVIDERS_FILE, "utf8"));
  } catch {
    return null;
  }
}

const ADD = {
  providerId: "my-gateway",
  name: "My gateway",
  baseUrl: "https://gateway.example/v1",
  apiStyle: "chat_completions",
  models: ["model-a", "model-b"],
};

/** A row of this plugin's own, i.e. one the host holds a credential for. */
function connectedRow(poolId) {
  return {
    id: `plugin:local.pi.keypool:${poolId}`,
    name: poolId,
    vendor_key: "custom",
    api_style: "chat_completions",
    base_url: "https://gateway.example/v1",
    enabled: 1,
    owner_plugin_id: "local.pi.keypool",
    updated_at: "2026-02-11 10:00:00",
    config_json: "{}",
    has_secret: 1,
  };
}

/** A provider the operator configured in Settings, on its own endpoint. */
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
});

test.after(async () => {
  await plugin.onUnload();
  syncLib.readAppProviders = realReadAppProviders;
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  fs.rmSync(manifestDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/* ------------------------------------------------------- adding a provider */

test("Add provider stores the pool, and the 2-second poll keeps it", async () => {
  assert.equal(presets.hasPreset(ADD.providerId), false, "nothing called my-gateway before this");

  const reply = await plugin.onPanelInvoke("keypool.addProvider", ADD);
  assert.equal(reply.ok, true, `the channel answered ${reply.error}`);
  assert.equal(reply.data.providerId, "my-gateway");
  assert.equal(reply.data.name, "My gateway");
  assert.equal(reply.data.baseUrl, "https://gateway.example/v1");
  assert.equal(reply.data.apiStyle, "chat_completions");
  assert.deepEqual(reply.data.models, [{ id: "model-a" }, { id: "model-b" }]);
  assert.equal(reply.data.needsReload, true, "a provider added mid-session needs a host reload");

  // What went to disk is exactly what the panel sent.
  const records = stored();
  assert.ok(Array.isArray(records), "custom providers live in one file, as a list");
  const record = records.find((entry) => entry.id === "my-gateway");
  // Stored under the key the panel named `providerId`, in the file's own shape.
  assert.deepEqual(record, {
    id: ADD.providerId,
    name: ADD.name,
    baseUrl: ADD.baseUrl,
    apiStyle: ADD.apiStyle,
    models: ADD.models,
  });

  // The poll: `overview()` re-syncs on every call and replaces the catalogue.
  // Three passes, because one would pass even if the second dropped it.
  for (const pass of [1, 2, 3]) {
    const row = card("my-gateway");
    assert.ok(row, `the card survived poll ${pass}`);
    assert.equal(row.origin, "custom", "the card says where it came from");
    assert.equal(row.baseUrl, "https://gateway.example/v1");
    assert.deepEqual(row.models, ["model-a", "model-b"]);
  }

  // A rebuild triggered by a real change in the app's table must keep it too.
  appRows = [appRow("settings-1", "https://settings.example/v1", "2026-02-11 09:00:00")];
  const rebuilt = plugin.__internals.syncProviders({ force: true });
  assert.equal(rebuilt.changed, true, "the app table change rewrote the manifest");
  assert.ok(card("my-gateway"), "a forced re-sync from a changed table keeps the custom provider");
});

test("a provider added in the panel reaches the manifest a restart reads", () => {
  const manifest = readManifest();
  const declared = manifest.contributes.providers.find((provider) => provider.id === "my-gateway");
  assert.ok(declared, "the manifest declares it, or a restart would never register the pool");
  assert.equal(declared.baseUrl, "https://gateway.example/v1");
  assert.equal(declared.apiStyle, "chat_completions");
  assert.equal(declared.authKind, "oauth", "the pool still supplies the credential through the OAuth hook");
  assert.deepEqual(declared.models, [{ id: "model-a" }, { id: "model-b" }]);
  assert.ok(
    manifest.net.domains.includes("gateway.example"),
    "the endpoint it will talk to is part of the declared outbound set",
  );
});

test("a provider may be added with no models yet, and the card shows none", async () => {
  const reply = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "empty-models",
    name: "Empty models",
    baseUrl: "https://empty.example/v1",
    apiStyle: "anthropic_messages",
    models: [],
  });
  assert.equal(reply.ok, true, `the channel answered ${reply.error}`);
  assert.deepEqual(reply.data.models, []);
  const row = card("empty-models");
  assert.ok(row);
  assert.deepEqual(row.models, []);
  const declared = readManifest().contributes.providers.find((provider) => provider.id === "empty-models");
  assert.deepEqual(declared.models, []);
});

/* -------------------------------------------------------------- validation */

test("a duplicate or unusable id is refused, and nothing is written", async () => {
  const before = stored().length;

  const duplicate = await plugin.onPanelInvoke("keypool.addProvider", ADD);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /already/i, "a second provider with the same id is refused");

  const curated = await plugin.onPanelInvoke("keypool.addProvider", {
    ...ADD,
    providerId: "openai",
    baseUrl: "https://api.openai.com/v1",
  });
  assert.equal(curated.ok, false, "an id the preset catalogue already uses is refused");

  for (const badId of ["My Gateway", "1gw", "-dash-", "UPPER", "with space", "providers", "model-overrides", "x".repeat(65)]) {
    const reply = await plugin.onPanelInvoke("keypool.addProvider", { ...ADD, providerId: badId });
    assert.equal(reply.ok, false, `"${badId}" must not become a provider id`);
  }

  const badUrl = await plugin.onPanelInvoke("keypool.addProvider", {
    ...ADD,
    providerId: "bad-url",
    baseUrl: "ftp://gateway.example/v1",
  });
  assert.equal(badUrl.ok, false, "a non-http(s) endpoint cannot be declared");

  const withCredentials = await plugin.onPanelInvoke("keypool.addProvider", {
    ...ADD,
    providerId: "leaky-url",
    baseUrl: "https://user:token@gateway.example/v1",
  });
  assert.equal(withCredentials.ok, false, "an endpoint carrying credentials is refused, not published");

  for (const [providerId, baseUrl] of [
    ["query-url", "https://query.example/v1?region=us"],
    ["fragment-url", "https://fragment.example/v1#models"],
  ]) {
    const reply = await plugin.onPanelInvoke("keypool.addProvider", { ...ADD, providerId, baseUrl });
    assert.equal(reply.ok, false, "a URL the request builder cannot append /models to is refused");
    assert.match(String(reply.error), /query or fragment/i);
  }

  const badStyle = await plugin.onPanelInvoke("keypool.addProvider", { ...ADD, providerId: "bad-style", apiStyle: "telepathy" });
  assert.equal(badStyle.ok, false, "an unknown API style is refused");

  const sameEndpoint = await plugin.onPanelInvoke("keypool.addProvider", {
    ...ADD,
    providerId: "second-pool",
    name: "Second pool",
  });
  assert.equal(sameEndpoint.ok, false, "one endpoint gets one pool card, the merge cannot hold two");

  assert.equal(stored().length, before, "a refused add writes nothing");
});

/* --------------------------------------------------- a hand-edited list */

test("an unusable stored entry is dropped and reported, not thrown", () => {
  const good = {
    id: "hand-made",
    name: "Hand made",
    baseUrl: "https://hand.example/v1",
    apiStyle: "responses",
    models: ["hand-model"],
  };
  const records = [
    good,
    { id: "Bad Id", name: "bad", baseUrl: "https://bad.example/v1", apiStyle: "responses", models: [] },
    { id: "no-url", name: "no url", baseUrl: "not a url", apiStyle: "responses", models: [] },
    { id: "no-style", name: "no style", baseUrl: "https://style.example/v1", apiStyle: "telepathy", models: [] },
    { id: "hand-made", name: "duplicate", baseUrl: "https://hand.example/v2", apiStyle: "responses", models: [] },
    { id: "bad-name", name: { toString: null }, baseUrl: "https://bad-name.example/v1", apiStyle: "responses", models: [] },
    "not an object",
  ];
  fs.writeFileSync(PROVIDERS_FILE, `${JSON.stringify(records, null, 2)}\n`);

  const result = plugin.__internals.syncProviders({ force: true });
  const view = plugin.__internals.overview();

  assert.ok(
    view.providers.some((provider) => provider.providerId === "hand-made"),
    "the entry that is usable still has a card",
  );
  for (const dropped of ["no-url", "no-style"]) {
    assert.equal(
      view.providers.some((provider) => provider.providerId === dropped),
      false,
      `${dropped} cannot back a pool and must not be declared`,
    );
  }
  assert.ok(Array.isArray(result.customsDropped), "the sync result reports what was dropped");
  assert.ok(result.customsDropped.length >= 3, `four entries are unusable, got ${result.customsDropped.length}`);
  for (const entry of result.customsDropped) {
    assert.ok(typeof entry.reason === "string" && entry.reason.length > 0, "each drop carries a reason");
  }
  assert.ok(
    !readManifest().contributes.providers.some(
      (provider) => provider.id === "no-url" || provider.id === "no-style" || provider.id === "Bad Id",
    ),
    "nothing unusable is published in the manifest",
  );

  // Later tests add providers through the public channel. Restore a clean file
  // rather than relying on an add operation to overwrite a partially bad file.
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify([]));
  plugin.__internals.syncProviders({ force: true });
});

/* ------------------------------------------------------------- authStart */

test("authStart names the real route when the host holds no credential", async () => {
  const add = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "authpool",
    name: "Auth pool",
    baseUrl: "https://auth.example/v1",
    apiStyle: "chat_completions",
    models: ["auth-model"],
  });
  assert.equal(add.ok, true, add.error);

  const keys = await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: "authpool",
    text: "sk-fixture-auth-1111",
  });
  assert.equal(keys.ok, true, keys.error);

  const reply = await plugin.onPanelInvoke("keypool.authStart", { providerId: "authpool" });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.data.state, "unsupported", "the plugin cannot start the host's sign-in");
  assert.match(reply.data.message, /Settings/, "and it names where the credential is really written");
  assert.match(reply.data.message, /AI providers/);
  assert.match(reply.data.message, /Connect key pool/i, "the exact control in that window");
  assert.equal(reply.data.loginUrl, undefined, "never a login URL this plugin cannot open");
});

test("authStart reports connected when the host already holds a credential", async () => {
  appRows = [connectedRow("authpool")];
  plugin.__internals.syncProviders({ force: true });

  const reply = await plugin.onPanelInvoke("keypool.authStart", { providerId: "authpool" });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.data.state, "connected");
  assert.equal(reply.data.loginUrl, undefined);
  assert.match(reply.data.message, /credential/i);

  appRows = [];
  plugin.__internals.syncProviders({ force: true });
});

test("authStart asks for a key first when the pool is empty", async () => {
  const added = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "empty-auth",
    name: "Empty auth pool",
    baseUrl: "https://empty-auth.example/v1",
    apiStyle: "chat_completions",
    models: ["auth-model"],
  });
  assert.equal(added.ok, true, added.error);
  const reply = await plugin.onPanelInvoke("keypool.authStart", { providerId: "empty-auth" });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.data.state, "unsupported");
  assert.match(reply.data.message, /key/i, "an empty pool is a missing key, not a missing sign-in");
  assert.equal(reply.data.loginUrl, undefined);
});

test("authStart on a provider that does not exist is an error, not a fake state", async () => {
  const reply = await plugin.onPanelInvoke("keypool.authStart", { providerId: "never-heard-of-it" });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Unknown key pool provider/);
});

/* ------------------------------------------------------- the merge, directly */

test("customs are merged before the configuredOnly cut, and yield to an app row on their endpoint", () => {
  const curated = [
    { id: "openai", name: "OpenAI key pool", baseUrl: "https://api.openai.com/v1", apiStyle: "responses", models: [{ id: "gpt-4o" }] },
  ];
  const appEntry = {
    id: "p_app1",
    name: "App key pool",
    baseUrl: "https://shared.example/v1",
    apiStyle: "chat_completions",
    models: [{ id: "app-model" }],
    origin: "app",
  };
  const own = {
    id: "custom-own",
    name: "Custom own",
    baseUrl: "https://own.example/v1",
    apiStyle: "chat_completions",
    models: [{ id: "own-model" }],
    origin: "custom",
  };
  // Same endpoint as the app row, spelled with a trailing slash.
  const shared = { ...own, id: "custom-shared", baseUrl: "https://shared.example/v1/" };

  const merged = syncLib.mergeCatalogue(curated, [appEntry], { configuredOnly: true, customs: [own, shared] });
  assert.deepEqual(
    merged.map((entry) => entry.id).sort(),
    ["custom-own", "p_app1"],
    "the custom providers survive the cut that drops the curated starter set",
  );
  assert.equal(merged.find((entry) => entry.id === "custom-own").origin, "custom");
  assert.equal(
    merged.filter((entry) => syncLib.normalizeBaseUrl(entry.baseUrl) === "https://shared.example/v1").length,
    1,
    "one endpoint still gets one card",
  );
});


test("all valid operator model IDs survive add and the catalogue merge", async () => {
  fs.writeFileSync(PROVIDERS_FILE, JSON.stringify([]));
  plugin.__internals.syncProviders({ force: true });
  const models = Array.from({ length: 25 }, (_, index) => `operator-model-${index}`);
  const reply = await plugin.onPanelInvoke("keypool.addProvider", {
    providerId: "many-models",
    name: "Many models",
    baseUrl: "https://many-models.example/v1",
    apiStyle: "chat_completions",
    models,
  });
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.data.modelsDropped, 0);
  assert.deepEqual(reply.data.models.map((model) => model.id), models);
  assert.deepEqual(card("many-models").models, models);
  const declared = readManifest().contributes.providers.find((provider) => provider.id === "many-models");
  assert.deepEqual(declared.models.map((model) => model.id), models);
});

test("an add that loses a race to a newly configured Settings endpoint rolls back its record", async () => {
  const id = "late-endpoint";
  const endpoint = "https://late-endpoint.example/v1";
  appRows = [];
  plugin.__internals.syncProviders({ force: true });
  const originalRead = syncLib.readAppProviders;
  syncLib.readAppProviders = () => ({
    rows: [appRow("late-settings", endpoint, "2026-02-11 11:00:00")],
    error: null,
  });
  try {
    const reply = await plugin.onPanelInvoke("keypool.addProvider", {
      providerId: id,
      name: "Late endpoint",
      baseUrl: endpoint,
      apiStyle: "chat_completions",
      models: ["late-model"],
    });
    assert.equal(reply.ok, false, "the Settings provider wins the endpoint race");
    assert.doesNotMatch(String(reply.error), /manifest publication/i);
    assert.equal(stored().some((entry) => entry.id === id), false, "no hidden provider record remains");
    assert.equal(JSON.parse(fs.readFileSync(PROVIDERS_FILE + ".bak", "utf8")).some(entry => entry.id === id), false,
      "a rejected record must not be resurrected from the backup");
    assert.equal(presets.hasPreset(id), false, "the rejected provider is not in the live catalogue");
  } finally {
    syncLib.readAppProviders = originalRead;
    appRows = [];
    plugin.__internals.syncProviders({ force: true });
  }
});


test("new custom providers cannot claim the Settings ID namespace", async () => {
  const reply = await plugin.onPanelInvoke("keypool.addProvider", {
    ...ADD, providerId: "p_unconfigured", baseUrl: "https://reserved-id.example/v1",
  });
  assert.equal(reply.ok, false);
  assert.match(String(reply.error), /reserved for Settings/i);
  assert.ok(!stored().some(entry => entry.id === "p_unconfigured"));
});
