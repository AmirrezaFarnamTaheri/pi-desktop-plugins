"use strict";

/**
 * The host contract, as the shipped host actually implements it.
 *
 * Every assertion here is something the plugin got wrong while its own suite was
 * green, because the suite stubbed a shape the host never sends:
 *
 *   - `pi.net.fetch` buffers the response into `{ status, headers, bodyText }`.
 *     There is no `body` field, so any code reading `.body` silently saw "".
 *   - `pool.classifyStatus` must recognise 402, because `lib/probe.js` remaps an
 *     `insufficient_quota` 429 to 402 on purpose.
 *   - the agent tool `keypool_status` declares a `providerId` argument, so it has
 *     to do something, and one unreadable pool file must not blind the tool to
 *     every other pool.
 */

process.env.PI_KEYPOOL_DISABLE_SYNC = "1";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const pool = require("../lib/pool");
const probe = require("../lib/probe");
const presets = require("../lib/presets");
const sync = require("../lib/sync");

const T0 = 1_700_000_000_000;

/* ------------------------------------------------------------------ probe body */

test("the probe reads the host's buffered body, not a field the host never sets", async () => {
  // Exactly the object the host's net.fetch bridge resolves with.
  const result = await probe.probeKey({
    preset: presets.getPreset("openai"),
    secret: "sk-live-aaaaaaaaaaaaaaaaaaaa",
    now: T0,
    fetch: async () => ({
      status: 429,
      headers: {},
      bodyText: JSON.stringify({ error: { code: "insufficient_quota" } }),
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 402, "an out-of-credit 429 is remapped to 402");
  assert.match(result.message, /out of credit/);
});

/* ----------------------------------------------------------------- failure class */

test("a 402 is the quota class, not the unknown fallback", () => {
  assert.equal(pool.classifyStatus(402), "quota");
  assert.equal(pool.classifyStatus(429), "rate_limit");
  assert.equal(pool.classifyStatus(401), "auth");
  assert.equal(pool.classifyStatus(503), "server");
  assert.equal(pool.classifyStatus(0), "network");
});

test("an out-of-credit key is benched for the documented hour, not thirty seconds", () => {
  const value = pool.normalizePool(
    { providerId: "p_q", keys: [{ id: "k1", secret: "sk-live-aaaaaaaaaaaaaaaaaaaa" }] },
    "p_q",
  );
  pool.noteResult(value, "k1", { ok: false, status: 402, message: "out of credit" }, T0);

  assert.equal(value.keys[0].cooldownUntil - T0, pool.BASE_COOLDOWN_MS.quota);
  assert.ok(value.keys[0].cooldownUntil - T0 >= 60 * 60_000);
  // And the key is out of the running while it waits.
  assert.equal(pool.selectKey(value, T0 + 1_000).degraded, true);
});

test("a 429 without a credit word stays a short rate-limit bench", () => {
  const value = pool.normalizePool(
    { providerId: "p_r", keys: [{ id: "k1", secret: "sk-live-aaaaaaaaaaaaaaaaaaaa" }] },
    "p_r",
  );
  pool.noteResult(value, "k1", { ok: false, status: 429 }, T0);
  assert.equal(value.keys[0].cooldownUntil - T0, pool.BASE_COOLDOWN_MS.rate_limit);
});

/* -------------------------------------------------------------------- masking */

test("a status row carries a digest of the key, never a slice of it", () => {
  // The shipped mask kept three leading and four trailing characters, so every
  // `keypool_status` row and every panel payload disclosed seven characters of
  // every key (`KPL********0001`) while the tool description promised otherwise.
  const masked = pool.maskSecret("abcdefghi");
  assert.match(masked, /^sha256:[0-9a-f]{6}$/);
  assert.ok(!masked.includes("abc"));
  assert.ok(!masked.includes("ghi"));

  // A long key is treated exactly like a short one: no prefix, no suffix, and the
  // length is not derivable from the mask either.
  const long = pool.maskSecret("sk-live-abcdefghijklmnop");
  assert.match(long, /^sha256:[0-9a-f]{6}$/);
  assert.equal(long.length, masked.length, "the mask has one fixed width");
  assert.equal(pool.maskSecret(""), "");
});

/* ------------------------------------------------------- tools against a host */

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-contract-"));

const tools = new Map();

globalThis.pi = {
  log() {},
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  commands: {
    async register() {},
    async unregister() {},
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
    async openPanel() {},
  },
  net: {
    async fetch() {
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");

test.after(async () => {
  await plugin.onUnload();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function seed() {
  await plugin.onLoad();
  await plugin.onPanelInvoke("keypool.addKey", {
    providerId: "openai",
    label: "primary",
    secret: "sk-live-aaaaaaaaaaaaaaaaaaaa",
  });
}

test("keypool_status honours the providerId it advertises", async () => {
  await seed();
  const status = await tools.get("keypool_status");
  assert.ok(status.schema.properties.providerId, "the schema advertises providerId");

  const all = await status.execute({});
  assert.ok(all.providers.length > 1, "no providerId still reports every pool");

  const one = await status.execute({ providerId: "openai" });
  assert.equal(one.providers.length, 1);
  assert.equal(one.providers[0].providerId, "openai");
  assert.equal(one.providers[0].keys, 1);

  await assert.rejects(() => status.execute({ providerId: "not-a-provider" }), /Unknown key pool provider/);
});

test("keypool_manage status reports the same filtered view", async () => {
  const managed = await tools.get("keypool_manage");
  const one = await managed.execute({ providerId: "openai", action: "status" });
  assert.equal(one.providers.length, 1);
  assert.equal(one.providers[0].providerId, "openai");
});

test("a corrupt pool file is quarantined instead of blinding the pool", async () => {
  // A truncated write or a hand-edited file is a real possibility. It used to make
  // the whole pool unusable until somebody repaired the file by hand; now the reader
  // moves it aside, starts from an empty document, and the status tool keeps answering.
  fs.writeFileSync(path.join(dataDir, "groq.json"), '{"keys": [', "utf8");

  const status = await tools.get("keypool_status").execute({});
  const groq = status.providers.find((provider) => provider.providerId === "groq");
  const openai = status.providers.find((provider) => provider.providerId === "openai");

  assert.equal(groq.error, null, "an unreadable file is repaired, not turned into an error");
  assert.equal(groq.keys, 0, "the pool reads as empty instead of refusing to load");
  assert.equal(openai.keys, 1, "the healthy pool is still reported");
  assert.ok(!JSON.stringify(status).includes("sk-live-"));

  // The bad copy is kept next to the pool it came from, with a timestamp in its name.
  const quarantined = fs.readdirSync(dataDir).filter((name) => /^groq\.json\.corrupt-/.test(name));
  assert.equal(quarantined.length, 1, "the corrupt file was moved aside exactly once");
});

test("keys stranded under the old derived id move to the card that is served", () => {
  // The live case: ten OpenRouter keys ended up in a file named after
  // p_<appProviderId> when the card briefly used that id. The card is back on the
  // curated id, so that file is unreachable — no card, no credential hook — and the
  // pool the operator sees reports zero. Adoption drains it.
  const derivedId = "p_ac4c515d320f42f0a2788568f101dd43";
  const strandedAt = path.join(dataDir, `${derivedId}.json`);
  const stranded = pool.emptyPool(derivedId);
  pool.addKey(stranded, { label: "key 1", secret: "sk-live-first-key-aaaa" }, Date.now());
  pool.addKey(stranded, { label: "key 2", secret: "sk-live-second-key-bbbb" }, Date.now());
  const migrationTime = Date.now();
  pool.noteResult(stranded, "k1", { ok: false, status: 429, retryAfterMs: 1_200_000, quota: { remainingRequests: 0, resetAt: migrationTime + 900_000 } }, migrationTime);
  fs.writeFileSync(strandedAt, JSON.stringify(stranded, null, 2), "utf8");

  presets.setSynced([
    {
      id: derivedId,
      appProviderId: "ac4c515d-320f-42f0-a278-8568f101dd43",
      name: "OpenRouter key pool",
      baseUrl: "https://openrouter.ai/api/v1",
      apiStyle: "chat_completions",
      models: [{ id: "openai/gpt-4o", contextWindow: 128000, maxTokens: 16384 }],
      origin: "app",
    },
  ]);
  assert.equal(presets.hasPreset("openrouter"), true, "the card keeps the endpoint-derived id");
  assert.equal(presets.hasPreset(derivedId), false, "the old derived id is not served any more");

  // A legacy filename alone cannot authorize migration. Record the verified
  // Settings identity for both historical allocations before moving credentials.
  const owner = sync.settingsIdentity(presets.getPreset("openrouter"));
  const ownersFile = path.join(dataDir, "settings-pool-owners.json");
  fs.writeFileSync(ownersFile, JSON.stringify({ version: 1, entries: [
    { id: derivedId, identity: owner }, { id: "openrouter", identity: owner },
  ] }));
  const adopted = plugin.__internals.adoptReplacedPools();
  assert.equal(adopted, 2, "both stranded keys were adopted");

  const survivor = JSON.parse(fs.readFileSync(path.join(dataDir, "openrouter.json"), "utf8"));
  assert.equal(survivor.keys.length, 2);
  assert.equal(survivor.keys[0].label, "key 1", "labels survive the move");
  assert.ok(survivor.keys[0].cooldownUntil >= migrationTime + 1_200_000, "migration preserves server cooldown");
  assert.equal(survivor.keys[0].quota.remainingRequests, 0);
  assert.equal(survivor.keys[0].quota.resetAt, migrationTime + 900_000);
  assert.equal(fs.existsSync(strandedAt), false, "the unreachable file is gone");

  // Idempotent: nothing left to adopt, and no throw.
  assert.equal(plugin.__internals.adoptReplacedPools(), 0);

  // The keys live under the id the credential hook asks for.
  assert.ok(presets.hasPreset("openrouter"));
  presets.setSynced([]);
});

test("connection state is unknown — not falsely negative — when it cannot be read", async () => {
  // Sync is switched off in this suite, so the provider table is never read: the
  // plugin must report null rather than accuse every pool of being disconnected.
  const overview = await plugin.onPanelInvoke("keypool.overview", {});
  assert.equal(overview.ok, true);
  for (const provider of overview.data.providers) {
    assert.equal(provider.connected, null, `${provider.providerId} reported ${provider.connected}`);
  }

  const status = await tools.get("keypool_status").execute({ providerId: "openai" });
  assert.equal(status.providers[0].connected, null);
});

test("a committed response must have a proven affinity and cannot borrow another session's key", async () => {
  const providerId = "mistral";
  await plugin.onPanelInvoke("keypool.addKey", { providerId, label: "first", secret: "fixture-first-credential" });
  await plugin.onPanelInvoke("keypool.addKey", { providerId, label: "second", secret: "fixture-second-credential" });
  const a = plugin.__internals.assignKey(providerId, { sessionId: "session-a" });
  const b = plugin.__internals.assignKey(providerId, { sessionId: "session-b" });
  assert.notEqual(a.key.id, b.key.id);
  assert.equal(plugin.__internals.assignKey(providerId, { sessionId: "session-a", committed: true }).key.id, a.key.id);
  assert.throws(() => plugin.__internals.assignKey(providerId, { sessionId: "unknown", committed: true }), /session|affinity|response/i);
  assert.throws(() => plugin.__internals.assignKey(providerId, { committed: true }), /session|affinity|response/i);
  const updated = await plugin.onPanelInvoke("keypool.updateKey", { providerId, keyId: a.key.id, patch: { secret: "fixture-replacement-credential" } });
  assert.equal(updated.ok, true);
  assert.throws(() => plugin.__internals.assignKey(providerId, { sessionId: "session-a", committed: true }), /session|affinity|response/i);
});

test("partial migration drains transferred keys and never replays their stale restrictions", () => {
  const staleId = "p_ac4c515d320f42f0a2788568f101dd43";
  const sourceFile = path.join(dataDir, staleId + ".json");
  const targetFile = path.join(dataDir, "openrouter.json");
  const target = pool.emptyPool("openrouter");
  for (let i=0; i<49; i++) pool.addKey(target, { secret: "fixture-existing-" + i }, T0);
  const orphan = pool.emptyPool(staleId);
  pool.addKey(orphan, { secret: "fixture-migrate-first", enabled: false }, T0);
  orphan.keys[0].enabled = false;
  pool.noteResult(orphan, "k1", { ok: false, status: 429, retryAfterMs: 1200000 }, Date.now());
  pool.addKey(orphan, { secret: "fixture-migrate-second" }, T0);
  fs.writeFileSync(sourceFile, JSON.stringify(orphan));
  fs.writeFileSync(targetFile, JSON.stringify(target));
  presets.setSynced([{ id: staleId, appProviderId: "ac4c515d-320f-42f0-a278-8568f101dd43", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiStyle: "chat_completions", models: [{ id: "openai/gpt-4o" }], origin: "app" }]);
  const owner = sync.settingsIdentity(presets.getPreset("openrouter"));
  fs.writeFileSync(path.join(dataDir, "settings-pool-owners.json"), JSON.stringify({ version: 1, entries: [
    { id: staleId, identity: owner }, { id: "openrouter", identity: owner },
  ] }));
  try {
    assert.equal(plugin.__internals.adoptReplacedPools(), 1);
    let remaining = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
    assert.deepEqual(remaining.keys.map(k => k.secret), ["fixture-migrate-second"]);
    const transferred = JSON.parse(fs.readFileSync(targetFile, "utf8"));
    const key = transferred.keys.find(k => k.secret === "fixture-migrate-first");
    assert.equal(key.enabled, false);
    assert.ok(key.cooldownUntil > Date.now());
    pool.updateKey(transferred, key.id, { enabled: true }, Date.now());
    fs.writeFileSync(targetFile, JSON.stringify(transferred));
    // Simulate a source-copy resurrection after a partial migration (old backup).
    fs.writeFileSync(sourceFile, JSON.stringify(orphan));
    assert.equal(plugin.__internals.adoptReplacedPools(), 0);
    const after = JSON.parse(fs.readFileSync(targetFile, "utf8")).keys.find(k => k.id === key.id);
    assert.equal(after.enabled, true);
    assert.equal(after.cooldownUntil, 0);
    remaining = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
    assert.deepEqual(remaining.keys.map(k => k.secret), ["fixture-migrate-second"]);
  } finally { presets.setSynced([]); }
});

test("no part of a key appears in a status row, a tool result or an overview payload", async () => {
  // A random tail, so a long run of one of these characters appearing anywhere in
  // the serialized output cannot be a coincidence of formatting. (A short window
  // would be: the payload is full of hex from the digests themselves.)
  const sentinels = [
    `kpSENTINEL${crypto.randomBytes(12).toString("hex")}`,
    `kpSECOND${crypto.randomBytes(12).toString("hex")}`,
  ];
  for (const secret of sentinels) {
    const result = await plugin.onPanelInvoke("keypool.addKey", { providerId: "deepseek", secret });
    assert.equal(result.ok, true, "the sentinel key was stored");
  }

  const status = await tools.get("keypool_status").execute({ providerId: "deepseek" });
  const overview = await plugin.onPanelInvoke("keypool.overview", {});
  const serialized = JSON.stringify(status) + JSON.stringify(overview);

  for (const secret of sentinels) {
    assert.ok(!serialized.includes(secret), "the whole key never appears");
    for (let index = 0; index + 10 <= secret.length; index += 1) {
      const run = secret.slice(index, index + 10);
      assert.ok(!serialized.includes(run), `a tool or panel payload disclosed ${run} of a key`);
    }
    // The exact shape the old mask produced — three leading and four trailing
    // characters around a star run. Eight stars occur nowhere else, so this is the
    // precise signature of a key disclosed by the mask itself.
    assert.ok(!serialized.includes(`${secret.slice(0, 3)}${"*".repeat(8)}`), "no prefix around a star run");
    assert.ok(!serialized.includes(`${"*".repeat(8)}${secret.slice(-4)}`), "no suffix after a star run");
  }

  // What a row does carry: a fixed-width digest, and the key's own id and label.
  const rows = status.providers[0].rows;
  assert.equal(rows.length, sentinels.length);
  for (const row of rows) {
    assert.match(row.masked, /^sha256:[0-9a-f]{6}$/);
    assert.match(row.id, /^k\d+$/);
    assert.ok(!row.masked.includes("*"), "a digest is not a star run of a known width");
  }
});
