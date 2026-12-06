"use strict";

// Sync reads the real app database and rewrites the real manifest, so the
// integration suite opts out and exercises sync separately (test/sync.test.js).
process.env.PI_KEYPOOL_DISABLE_SYNC = "1";

/**
 * Integration checks: drive the real `main.js` through the two hook surfaces the
 * host actually uses — `onProviderOAuth` (login + per-request refresh) and
 * `onPanelInvoke` (what the panel calls) — against a stub host.
 *
 * The stub reproduces the contract this plugin depends on:
 *   - `pi.plugin.getDataPath()` gives it a private directory,
 *   - `onProviderOAuth` is asked for a credential, then asked again whenever the
 *     stored one is close to expiry (the pool mints one-second credentials on
 *     purpose, so that is every request),
 *   - `pi.net.fetch` is the only network access it has.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-test-"));

const commands = new Map();
const tools = new Map();
const logs = [];
let fetchImpl = async () => ({ status: 200, headers: {}, bodyText: "{}" });

globalThis.pi = {
  log(level, message) {
    logs.push({ level, message });
  },
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  commands: {
    async register(command) {
      commands.set(command.id, command);
    },
    async unregister(id) {
      commands.delete(id);
    },
  },
  agent: {
    async registerTool(tool) {
      tools.set(tool.name, tool);
    },
    async unregisterTool(name) {
      tools.delete(name);
    },
  },
  ui: {
    async openPanel() {
      openedPanels.push(Date.now());
    },
    async showToast() {},
  },
  net: {
    async fetch(request) {
      return fetchImpl(request);
    },
  },
};

const plugin = require("../main");

test.after(async () => {
  await plugin.onUnload();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- loading */
const openedPanels = [];

test("onLoad registers the command and both agent tools", async () => {
  await plugin.onLoad();
  assert.ok(commands.has("keypool.open"), "the panel command is registered");
  assert.ok(tools.has("keypool_status"), "keypool_status is registered");
  assert.ok(tools.has("keypool_manage"), "keypool_manage is registered");
  assert.match(commands.get("keypool.open").title, /Key Pool/);
});

test("the agent tools are described and never accept key material", () => {
  const manage = tools.get("keypool_manage");
  assert.equal(manage.risk, "medium");
  assert.deepEqual(Object.keys(manage.schema.properties).sort(), [
    "action",
    "keyId",
    "providerId",
    "strategy",
  ]);
  const status = tools.get("keypool_status");
  assert.equal(status.risk, "low");
});

/* --------------------------------------------------------------------- pools */

test("every declared provider starts with an empty pool", async () => {
  const overview = await plugin.onPanelInvoke("keypool.overview", {});
  assert.equal(overview.ok, true);
  // Count comes from the catalogue so adding a provider cannot silently break this.
  assert.equal(overview.data.providers.length, require("../lib/presets").PRESETS.length);
  for (const provider of overview.data.providers) {
    assert.equal(provider.pool.total, 0);
    assert.equal(provider.error, null);
  }
});

test("adding a key stores it and never returns the secret", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    label: "primary",
    secret: "sk-live-aaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(result.ok, true);
  assert.equal(result.keyId, "k1");

  const view = result.data;
  assert.equal(view.total, 1);
  assert.equal(view.keys[0].label, "primary");
  assert.ok(!view.keys[0].masked.includes("aaaaaaaa"));
  assert.ok(!JSON.stringify(result).includes("sk-live-aaaaaaaaaaaaaaaaaaaa"));
});

test("a duplicate key is rejected with a message for the UI", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    secret: "sk-live-aaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /already in the pool/);
});

test("an unknown provider is rejected", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "not-a-provider",
    secret: "sk-live-bbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Unknown key pool provider/);
});

test("a second key can be added and the pool reports both", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    label: "backup",
    secret: "sk-live-bbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.total, 2);
  assert.equal(result.data.ready, 2);
});

/* --------------------------------------------------------------- credentials */

test("login returns the first key as an access token with a short lifetime", async () => {
  const before = Date.now();
  const credential = await plugin.onProviderOAuth({ operation: "login", providerId: "openai" });
  const after = Date.now();
  assert.equal(credential.accessToken, "sk-live-aaaaaaaaaaaaaaaaaaaa");
  assert.ok(credential.refreshToken, "the host needs a refresh token to refresh at all");
  assert.ok(credential.expiresAt >= before + 1_000 && credential.expiresAt <= after + 1_000,
    "the credential must expire 1 second after creation, independent of login I/O latency");
  assert.match(credential.accountLabel, /2\/2 keys ready/);
});

test("each refresh rotates to the next key", async () => {
  const first = await plugin.onProviderOAuth({ operation: "refresh", providerId: "openai" });
  const second = await plugin.onProviderOAuth({ operation: "refresh", providerId: "openai" });
  assert.equal(first.accessToken, "sk-live-bbbbbbbbbbbbbbbbbbbb");
  assert.equal(second.accessToken, "sk-live-aaaaaaaaaaaaaaaaaaaa");
  assert.notEqual(first.accessToken, second.accessToken);
});

test("a provider with no keys refuses to sign in, with an actionable message", async () => {
  await assert.rejects(
    () => plugin.onProviderOAuth({ operation: "login", providerId: "groq" }),
    /add at least one key/i,
  );
});

test("an unsupported operation is rejected", async () => {
  await assert.rejects(
    () => plugin.onProviderOAuth({ operation: "logout", providerId: "openai" }),
    /Unsupported provider operation/,
  );
});

/* -------------------------------------------------------------------- probing */

test("a probe records the remaining budget from the provider's headers", async () => {
  fetchImpl = async () => ({
    status: 200,
    headers: {
      "x-ratelimit-limit-requests": "500",
      "x-ratelimit-remaining-requests": "42",
      "x-ratelimit-reset-requests": "1m0s",
    },
    bodyText: "{}",
  });
  const result = await plugin.onPanelInvoke("keypool.probe", { providerId: "openai", keyId: "k1" });
  assert.equal(result.ok, true);
  assert.equal(result.data.probed, 1);
  assert.equal(result.data.results[0].ok, true);
  const row = result.data.pool.keys.find((entry) => entry.id === "k1");
  assert.equal(row.quota.remainingRequests, 42);
  assert.equal(row.quota.limitRequests, 500);
  assert.equal(row.state, "ready");
});

test("a 429 benches the probed key and the pool routes around it", async () => {
  fetchImpl = async () => ({ status: 429, headers: { "retry-after": "120" }, bodyText: "" });
  const result = await plugin.onPanelInvoke("keypool.probe", { providerId: "openai", keyId: "k1" });
  assert.equal(result.data.results[0].ok, false);

  const view = result.data.pool;
  const benched = view.keys.find((entry) => entry.id === "k1");
  assert.equal(benched.state, "cooldown");
  // The countdown is measured against a slightly later clock, so allow a second.
  assert.ok(benched.cooldownMs >= 119_000, `expected about 120s, got ${benched.cooldownMs}`);

  const credential = await plugin.onProviderOAuth({ operation: "refresh", providerId: "openai" });
  assert.equal(credential.accessToken, "sk-live-bbbbbbbbbbbbbbbbbbbb", "traffic moves to the healthy key");
});

test("clearing the bench brings the key back", async () => {
  const result = await plugin.onPanelInvoke("keypool.updateKey", {
    providerId: "openai",
    keyId: "k1",
    patch: { resetCooldown: true },
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.keys.find((entry) => entry.id === "k1").state, "ready");
});

/* ------------------------------------------------------------------ strategy */

test("the rotation strategy can be switched and is rejected when unknown", async () => {
  const applied = await plugin.onPanelInvoke("keypool.setStrategy", {
    providerId: "openai",
    strategy: "least_used",
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.data.strategy, "least_used");

  const rejected = await plugin.onPanelInvoke("keypool.setStrategy", {
    providerId: "openai",
    strategy: "chaotic",
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Unknown strategy/);
});

test("disabling every key makes a refresh fail loudly instead of silently", async () => {
  await plugin.onPanelInvoke("keypool.updateKey", { providerId: "openai", keyId: "k1", patch: { enabled: false } });
  await plugin.onPanelInvoke("keypool.updateKey", { providerId: "openai", keyId: "k2", patch: { enabled: false } });
  await assert.rejects(
    () => plugin.onProviderOAuth({ operation: "refresh", providerId: "openai" }),
    /Every key for/,
  );
  await plugin.onPanelInvoke("keypool.updateKey", { providerId: "openai", keyId: "k1", patch: { enabled: true } });
  await plugin.onPanelInvoke("keypool.updateKey", { providerId: "openai", keyId: "k2", patch: { enabled: true } });
});

/* -------------------------------------------------------------------- removal */

test("removing a key leaves the rest of the pool usable", async () => {
  const removed = await plugin.onPanelInvoke("keypool.removeKey", { providerId: "openai", keyId: "k2" });
  assert.equal(removed.ok, true);
  assert.equal(removed.data.total, 1);
  const credential = await plugin.onProviderOAuth({ operation: "refresh", providerId: "openai" });
  assert.equal(credential.accessToken, "sk-live-aaaaaaaaaaaaaaaaaaaa");
});

/* --------------------------------------------------------------------- tools */

test("keypool_status reports state but no secrets", async () => {
  const status = await tools.get("keypool_status").execute({});
  const openai = status.providers.find((provider) => provider.providerId === "openai");
  assert.equal(openai.keys, 1);
  assert.ok(!JSON.stringify(status).includes("sk-live-"));
});

test("keypool_manage can disable a key and refuses to add one", async () => {
  const disabled = await tools.get("keypool_manage").execute({
    providerId: "openai",
    action: "disable",
    keyId: "k1",
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.pool.ready, 0);

  await assert.rejects(
    () => tools.get("keypool_manage").execute({ providerId: "openai", action: "addKey" }),
    /Unknown action/,
  );
  await tools.get("keypool_manage").execute({ providerId: "openai", action: "enable", keyId: "k1" });
});

/* ---------------------------------------------------------------- persistence */

test("the pool is written to the plugin data directory as a private file", () => {
  const file = path.join(dataDir, "openai.json");
  assert.ok(fs.existsSync(file), "the pool file exists");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.nextId, 3, "the id counter survives the removal");
  assert.equal(stored.keys.length, 1);
  if (process.platform !== "win32") {
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `expected mode 0600, got ${mode.toString(8)}`);
  }
});

test("no log line ever contains a key", () => {
  for (const entry of logs) {
    assert.ok(!entry.message.includes("sk-live-"), `a log line leaked a key: ${entry.message}`);
  }
});

/* ----------------------------------------------------------------------- dock */

test("the dock can ask the plugin process to open the full panel", async () => {
  // A sidebar view cannot call `pi.ui.openPanel` itself, so the panel-open
  // channel is proxied through the plugin process.
  const before = openedPanels.length;
  const result = await plugin.onPanelInvoke("keypool.openPanel", {});
  assert.equal(result.ok, true);
  assert.equal(openedPanels.length, before + 1, "ui.openPanel was called");
});

test("an unknown panel channel is reported, not thrown", async () => {
  const result = await plugin.onPanelInvoke("keypool.nope", {});
  assert.equal(result.ok, false);
  assert.match(result.error, /unknown channel/);
});

test("a pasted batch of keys is split, numbered and reported per key", async () => {
  // Commas, semicolons and new lines: the three separators a real paste arrives with.
  const result = await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: "groq",
    text: "sk-live-bbbbbbbbbbbbbbbbbbbb, sk-live-cccccccccccccccccccc\nsk-live-dddddddddddddddddddd\nsk-live-bbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.added.length, 3, "three distinct keys were added");
  assert.equal(result.data.duplicates, 1, "the repeat inside the paste is counted, not re-added");
  assert.deepEqual(result.data.added.map((entry) => entry.label), ["key 1", "key 2", "key 3"]);
  assert.equal(result.data.pool.total, 3);
  assert.ok(!JSON.stringify(result).includes("sk-live-bbbbbbbbbbbbbbbbbbbb"), "no secret comes back");
});

test("a rejected key in a batch is reported by its mask, never its value", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: "groq",
    text: "sk-live-bbbbbbbbbbbbbbbbbbbb, short",
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.added.length, 0);
  assert.equal(result.data.rejected.length, 2);
  assert.match(result.data.rejected[0].error, /already in the pool/);
  assert.match(result.data.rejected[1].error, /at least/);
  assert.ok(result.data.rejected.every((entry) => entry.masked.length > 0));
  assert.ok(!JSON.stringify(result).includes("sk-live-bbbbbbbbbbbbbbbbbbbb"));
  assert.equal(result.data.pool.total, 3, "the pool is untouched by a rejected batch");
});

test("an empty paste is refused with a message the UI can show", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKeys", { providerId: "groq", text: " , ; \n " });
  assert.equal(result.ok, false);
  assert.match(result.error, /Paste at least one key/);
});

test("the single-key channel splits a comma paste instead of storing one blob", async () => {
  // A panel window opened before the batch channel existed sends the whole paste
  // as one "secret". Storing that as one key is the bug this guards.
  const result = await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "deepseek",
    secret: "sk-live-1111111111111111, sk-live-2222222222222222",
    label: "paste",
  });
  assert.equal(result.ok, true);
  assert.equal(result.added.length, 2, "a comma paste is two keys, not one");
  assert.equal(result.keyId, "k1");
  assert.equal(result.data.total, 2);
  const labels = result.data.keys.map((row) => row.label);
  assert.deepEqual(labels, ["paste 1", "paste 2"], "a batch is numbered, not one labelled blob");
});

test("the single-key channel still reports a genuinely bad key as a failure", async () => {
  const result = await plugin.onPanelInvoke("keypool.addKey", { providerId: "deepseek", secret: "short" });
  assert.equal(result.ok, false);
  assert.match(result.error, /at least/);
});

test("no stored secret ever contains a separator", () => {
  const files = fs.readdirSync(dataDir).filter((name) => name.endsWith(".json"));
  for (const name of files) {
    const doc = JSON.parse(fs.readFileSync(path.join(dataDir, name), "utf8"));
    for (const key of doc.keys || []) {
      assert.ok(!/[\s,;]/.test(key.secret), `${name}/${key.id} holds a separator — a paste was not split`);
    }
  }
});
