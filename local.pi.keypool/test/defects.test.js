"use strict";

/**
 * Regressions a real-host pass found, each with the failure it produced.
 *
 * These drive the real `main.js` against a stub host, because every one of them
 * lived in the glue between the host API and the plugin's own modules:
 *
 *   - `path.join(getDataPath(), "pi.sqlite")` joined a promise, so the overview,
 *     `keypool.sync` and both agent tools threw a `TypeError` on the `workbench`
 *     runtime;
 *   - a failed provider-table read was returned but never stored, so
 *     `overview().sync` reported a missing database as healthy;
 *   - a 50-key paste did 50 read-modify-write cycles (1207 ms measured);
 *   - a probe of an unknown key answered `{ok: true, probed: 0}`;
 *   - `registered` counted declarations the host then rejected, and `registerPending`
 *     stayed at its load-time value because the promise callbacks updated another
 *     object;
 *   - two refusal messages named a cause that had not happened: a reset header of
 *     `1e20` crashed `toISOString()` instead of refusing, and one key's deadline was
 *     reported as every key's;
 *   - a caller-supplied `providerId` was echoed unbounded.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-defects-"));
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-defects-manifest-"));
// The manifest is rewritten at load; never the shipped one.
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;
// Sync is exercised here, but only against the stubbed reader below: the real
// provider table is never opened.
delete process.env.PI_KEYPOOL_DISABLE_SYNC;
delete process.env.PI_KEYPOOL_PROVIDER_DB;

const storage = require("../lib/storage");
const pool = require("../lib/pool");
const presets = require("../lib/presets");
const syncLib = require("../lib/sync");

/** One configured provider in the app's table, enough for a sync to have work. */
const APP_ROW = {
  id: "d86ea8b8-4ddb-4a24-9176-03e04106d7c5",
  name: "verboo",
  vendor_key: "custom",
  api_style: "chat_completions",
  base_url: "https://code.verboo.ai/router/v1",
  enabled: 1,
  owner_plugin_id: null,
  updated_at: "2026-02-11 09:00:00",
  config_json: JSON.stringify({ models: [{ id: "verboo-flash-1" }] }),
};

let appRows = [APP_ROW];
let appError = null;
const realReadAppProviders = syncLib.readAppProviders;
syncLib.readAppProviders = () => ({ rows: appError ? [] : appRows, error: appError });

/** Counts every pool file write, so "one paste, one write" is measurable. */
let poolWrites = 0;
const realCreateStore = storage.createStore;
storage.createStore = (...args) => {
  const created = realCreateStore(...args);
  const realWrite = created.write.bind(created);
  created.write = (providerId, value) => {
    poolWrites += 1;
    return realWrite(providerId, value);
  };
  return created;
};

const tools = new Map();

globalThis.pi = {
  log() {
    /* the suite asserts on results, not on the log */
  },
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: {
    async registerTool(tool) {
      tools.set(tool.name, tool);
    },
    async unregisterTool(name) {
      tools.delete(name);
    },
  },
  ui: { async openPanel() {}, async showToast() {} },
  net: {
    async fetch() {
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");

test.after(async () => {
  await plugin.onUnload();
  syncLib.readAppProviders = realReadAppProviders;
  storage.createStore = realCreateStore;
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(manifestDir, { recursive: true, force: true });
});

/* --------------------------------------------------------- the workbench runtime */

test("the workbench runtime resolves a real provider-table path instead of joining a promise", async () => {
  globalThis.pi.app = { runtime: "workbench" };
  try {
    // `getDataPath()` is async; onLoad awaits it once and everything else reads
    // the resolved directory.
    await plugin.onLoad();

    const dbPath = plugin.__internals.appProviderDbPath();
    assert.equal(typeof dbPath, "string", "the path must be a string, not a Promise");
    assert.equal(dbPath, path.join(dataDir, "pi.sqlite"));

    // Every surface that broke with "The \"path\" argument must be of type string".
    const overview = plugin.__internals.overview();
    assert.ok(overview && Array.isArray(overview.providers));
    assert.ok(!String(overview.sync && overview.sync.error).includes("Promise"));

    const sync = await plugin.onPanelInvoke("keypool.sync", {});
    assert.equal(sync.ok, true, `keypool.sync failed: ${sync.error}`);

    const panel = await plugin.onPanelInvoke("keypool.overview", {});
    assert.equal(panel.ok, true, `keypool.overview failed: ${panel.error}`);

    const status = await tools.get("keypool_status").execute({ providerId: "openai" });
    assert.equal(status.providers.length, 1);

    const managed = await tools.get("keypool_manage").execute({ providerId: "openai", action: "status" });
    assert.equal(managed.providers.length, 1);
  } finally {
    delete globalThis.pi.app;
  }
});

/* --------------------------------------------------------- the provider-table read */

test("a failed provider-table read reaches overview().sync and keeps the catalogue", async () => {
  appError = null;
  const good = plugin.__internals.syncProviders({ force: true });
  assert.equal(good.error, null);
  assert.ok(good.synced >= 1, "the app's provider was synced");
  const catalogued = good.synced;

  // The database is gone (unmounted, deleted, locked out): keep the catalogue and
  // say so. Returning the error without storing it left every card looking healthy.
  appError = "provider database not found";
  try {
    plugin.__internals.syncProviders();
    const overview = plugin.__internals.overview();
    assert.match(
      String(overview.sync && overview.sync.error),
      /provider database not found/,
      "the sync error has to be in the stored result the panel reads",
    );
    assert.equal(overview.sync.synced, catalogued, "the catalogue is kept, not rebuilt from nothing");

    const panel = await plugin.onPanelInvoke("keypool.sync", {});
    assert.equal(panel.ok, true);
    assert.match(String(panel.data.error), /provider database not found/);
    assert.ok(panel.data.providers.length > 0, "the provider list was not emptied");
  } finally {
    appError = null;
  }
});

/* ------------------------------------------------------------------ the paste path */

test("a 50-key paste writes the pool file once, not once per key", async () => {
  const secrets = Array.from(
    { length: 50 },
    (_, index) => `fixture-paste-${String(index).padStart(3, "0")}-tail`,
  );
  poolWrites = 0;
  const result = await plugin.onPanelInvoke("keypool.addKeys", { providerId: "groq", text: secrets.join("\n") });

  assert.equal(result.ok, true, `addKeys failed: ${result.error}`);
  assert.equal(result.data.added.length, 50);
  assert.equal(poolWrites, 1, `one paste wrote the pool file ${poolWrites} times`);

  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "groq.json"), "utf8"));
  assert.equal(saved.keys.length, 50, "and every key of the batch is in it");
  assert.equal(saved.keys.filter((key) => key.enabled).length, 50);
});

/* ---------------------------------------------------------------- probe a key id */

test("a probe for a key that does not exist is an error, not a silent no-op", async () => {
  await plugin.onPanelInvoke("keypool.addKeys", { providerId: "xai", text: "fixture-xai-key-0001" });

  const missing = await plugin.onPanelInvoke("keypool.probe", { providerId: "xai", keyId: "k77" });
  assert.equal(missing.ok, false, "probing an unknown key must not answer ok");
  assert.match(missing.error, /Unknown key: k77/);

  // The real key still probes: the check is about the id, not about probing.
  const known = await plugin.onPanelInvoke("keypool.probe", { providerId: "xai", keyId: "k1" });
  assert.equal(known.ok, true);
  assert.equal(known.data.probed, 1);
});

/* --------------------------------------------------------------- declare to host */

test("registered counts the declarations the host accepted, not the calls it was given", async () => {
  const declarations = presets.manifestProviders();
  assert.ok(declarations.length > 0);

  globalThis.pi.provider = {
    register() {
      return Promise.reject(new Error("host refused the declaration"));
    },
  };
  try {
    const refused = plugin.__internals.declareToHost(declarations);
    assert.equal(refused.registered, 0, "no answer has arrived, so nothing was registered");
    assert.equal(refused.pending, declarations.length);
    // Let the rejections settle.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(refused.registered, 0, "a rejected declaration was never registered");
    assert.equal(refused.pending, 0);
    assert.equal(refused.errors.length, declarations.length);
    assert.match(refused.errors[0].error, /refused/);
  } finally {
    // A host that answers synchronously is still counted immediately.
    globalThis.pi.provider = { register() {} };
    try {
      const accepted = plugin.__internals.declareToHost(declarations);
      assert.equal(accepted.registered, declarations.length);
      assert.deepEqual(accepted.errors, []);
    } finally {
      delete globalThis.pi.provider;
    }
  }
});

/* ------------------------------------------------------------ refusal messages */

test("a committed response that named no session says so instead of blaming a key", async () => {
  await plugin.onPanelInvoke("keypool.addKeys", {
    providerId: "mistral",
    text: "fixture-mistral-key-aaaa\nfixture-mistral-key-bbbb",
  });

  assert.throws(
    () => plugin.__internals.assignKey("mistral", { committed: true }),
    /did not identify its session/,
    "no session ever held a key, so no key became unavailable",
  );
  assert.throws(
    () => plugin.__internals.assignKey("mistral", { sessionId: "never-seen", committed: true }),
    /no key on record/,
  );

  // A session that really did have a key keeps the original message: its key was
  // benched while the response was in flight.
  const assigned = plugin.__internals.assignKey("mistral", { sessionId: "pinned" });
  const file = path.join(dataDir, "mistral.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const pinned = saved.keys.find((key) => key.id === assigned.key.id);
  pinned.quota = { ...pinned.quota, remainingRequests: 0, resetAt: Date.now() + 600_000 };
  fs.writeFileSync(file, JSON.stringify(saved), "utf8");
  assert.throws(
    () => plugin.__internals.assignKey("mistral", { sessionId: "pinned", committed: true }),
    /the key serving this session became unavailable/,
  );
});

test("an exhausted request budget is not reported as a cooldown", () => {
  const resetAt = Date.now() + 120_000;
  const exa = pool.emptyPool("xai");
  pool.addKey(exa, { secret: "fixture-xai-budget-0001" }, Date.now() - 1_000);
  exa.keys[0].quota = { ...exa.keys[0].quota, limitRequests: 100, remainingRequests: 0, resetAt };
  fs.writeFileSync(path.join(dataDir, "xai.json"), JSON.stringify(exa), "utf8");

  assert.throws(
    () => plugin.__internals.assignKey("xai", {}),
    (error) => {
      assert.match(error.message, /out of request budget/, "the gate is quota, not a cooldown");
      assert.ok(!/in cooldown/.test(error.message), "and it must not be called a cooldown");
      assert.ok(error.message.includes(new Date(resetAt).toISOString()), "the reset time is the actionable part");
      return true;
    },
  );
});

/* --------------------------------------------------------- unbounded echo */

test("a 100 kB providerId is not echoed back in the error", async () => {
  const huge = "x".repeat(100_000);
  await assert.rejects(
    () => tools.get("keypool_status").execute({ providerId: huge }),
    (error) => {
      assert.ok(error.message.length < 200, `the error carried ${error.message.length} characters`);
      assert.match(error.message, /Unknown key pool provider/);
      return true;
    },
  );
});

/* ------------------------------------------------------ refusal across a pool */

test("an unusable reset header is a refusal, not a RangeError", () => {
  // `1e20` is finite and positive, so normalisation keeps it; `new Date(1e20)` is
  // outside the range a Date can represent and `.toISOString()` threw a RangeError
  // out of the credential hook — a crash where a quota refusal belonged.
  const deepseek = pool.emptyPool("deepseek");
  pool.addKey(deepseek, { secret: "fixture-deepseek-budget-1" }, Date.now() - 1_000);
  deepseek.keys[0].quota = { ...deepseek.keys[0].quota, limitRequests: 100, remainingRequests: 0, resetAt: 1e20 };
  fs.writeFileSync(path.join(dataDir, "deepseek.json"), JSON.stringify(deepseek), "utf8");

  assert.throws(
    () => plugin.__internals.assignKey("deepseek", {}),
    (error) => {
      assert.ok(!(error instanceof RangeError), "a header the pool cannot trust must not throw a RangeError");
      assert.match(error.message, /out of request budget/, "the gate is still the request budget");
      assert.ok(!/Invalid time value/i.test(error.message + String(error.cause || "")), "and no date leaked into it");
      return true;
    },
  );
});

test("the refusal names the soonest recovery, not the key with the later deadline", () => {
  const now = Date.now();
  const soon = now + 5 * 60_000;
  const later = now + 3 * 60 * 60_000;
  const groq = pool.emptyPool("groq");
  pool.addKey(groq, { secret: "fixture-groq-budget-aaa" }, now - 1_000);
  pool.addKey(groq, { secret: "fixture-groq-budget-bbb" }, now - 1_000);
  // k1 is out of budget until `later` and is the key `selectKey` hands back (its
  // cooldown is zero). k2 is only cooling down and recovers in five minutes, so
  // "every enabled key is out of request budget, next reset in three hours" was
  // wrong twice over.
  groq.keys[0].quota = { ...groq.keys[0].quota, limitRequests: 100, remainingRequests: 0, resetAt: later };
  groq.keys[1].cooldownUntil = soon;
  fs.writeFileSync(path.join(dataDir, "groq.json"), JSON.stringify(groq), "utf8");

  assert.throws(
    () => plugin.__internals.assignKey("groq", {}),
    (error) => {
      assert.ok(
        !/every enabled key is out of request budget/.test(error.message),
        `one key still has budget: ${error.message}`,
      );
      assert.ok(error.message.includes(new Date(soon).toISOString()), "the soonest recovery is the actionable part");
      assert.ok(!error.message.includes(new Date(later).toISOString()), "the later deadline is not the answer");
      return true;
    },
  );
});

/* -------------------------------------------------------- pending declarations */

test("a pending declaration settles in overview().sync instead of staying pending", async () => {
  const declarations = presets.manifestProviders();
  const resolvers = [];
  globalThis.pi.provider = {
    register() {
      return new Promise((resolve) => resolvers.push(resolve));
    },
  };
  try {
    plugin.__internals.declareAtLoad();
    let sync = plugin.__internals.overview().sync;
    assert.equal(sync.registerPending, declarations.length, "the host has not answered yet");
    assert.equal(sync.registered, 0);

    // The host takes every declaration.
    for (const resolve of resolvers) resolve();
    await new Promise((resolve) => setImmediate(resolve));

    sync = plugin.__internals.overview().sync;
    assert.equal(
      sync.registerPending,
      0,
      "the counters have to come from the live record, not from a copy taken at load",
    );
    assert.equal(sync.registered, declarations.length, "and the answers are counted");
  } finally {
    delete globalThis.pi.provider;
  }
});
