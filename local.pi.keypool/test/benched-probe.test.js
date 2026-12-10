"use strict";

/**
 * A wrongly benched key has to be able to come back.
 *
 * A credential is benched by a probe that failed (a 429, a timeout, a provider
 * hiccup) and it stays benched until its cooldown expires. The auto-probe is the
 * only thing that ever revisits a key without an operator clicking it — and it
 * skipped exactly the keys that are cooling down. So a pool whose keys were all
 * benched was a dead end: requests were refused, no probe ever ran on those keys,
 * and nothing but the operator's "Clear bench" button could bring one back. The
 * tick now probes the key that recovers soonest when every enabled key is
 * benched, which is the one credential that can be saved first.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-benched-"));
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-benched-manifest-"));
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;
process.env.PI_KEYPOOL_DISABLE_SYNC = "1";
delete process.env.PI_KEYPOOL_PROVIDER_DB;

const SECRETS = { k1: "sk-fixture-benched-1", k2: "sk-fixture-benched-2" };
const requests = [];

globalThis.pi = {
  log() {},
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: { async registerTool() {}, async unregisterTool() {} },
  ui: { async openPanel() {}, async showToast() {} },
  net: {
    async fetch(request) {
      requests.push(request);
      // A healthy answer: the bench was wrong, which is the whole point.
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");
const providerId = "openai";
const poolFile = path.join(dataDir, `${providerId}.json`);

function seedBenchedPool() {
  const now = Date.now();
  const benched = (id, cooldownInMs, backoffLevel) => ({
    id,
    label: id,
    secret: SECRETS[id],
    weight: 1,
    enabled: true,
    createdAt: now - 60 * 60_000,
    assignedCount: 1,
    lastAssignedAt: now - 60 * 60_000,
    lastUsedAt: now - 60 * 60_000,
    cooldownUntil: now + cooldownInMs,
    backoffLevel,
    // A probe result old enough to be "stale": the two reasons the tick has for
    // picking a key used to exclude each other, so a benched key was invisible.
    lastOutcome: { at: now - 60 * 60_000, ok: false, status: 429, kind: "rate_limit", message: "429" },
    quota: { limitRequests: null, remainingRequests: null, resetAt: null, limitTokens: null, remainingTokens: null },
  });
  fs.writeFileSync(
    poolFile,
    JSON.stringify({
      version: 1,
      providerId,
      strategy: "round_robin",
      cursor: null,
      nextId: 3,
      keys: [benched("k1", 5 * 60_000, 3), benched("k2", 60_000, 1)],
    }),
    "utf8",
  );
}

test.after(async () => {
  await plugin.onUnload();
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  delete process.env.PI_KEYPOOL_DISABLE_SYNC;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(manifestDir, { recursive: true, force: true });
});

test("a fully benched pool probes the key that recovers soonest", async () => {
  await plugin.onLoad();
  seedBenchedPool();
  requests.length = 0;

  await plugin.__internals.autoProbeTick();

  const probed = requests.map((request) => request.headers.authorization);
  assert.deepEqual(
    probed,
    [`Bearer ${SECRETS.k2}`],
    "the key with the nearest deadline is the one worth a probe, and only it",
  );

  const after = JSON.parse(fs.readFileSync(poolFile, "utf8"));
  const key = after.keys.find((entry) => entry.id === "k2");
  assert.equal(key.cooldownUntil, 0, "a healthy probe clears the bench it disproved");
  assert.equal(key.backoffLevel, 0, "and resets the backoff as well");
  const other = after.keys.find((entry) => entry.id === "k1");
  assert.ok(other.cooldownUntil > Date.now(), "the other benched key is left alone until its turn");
});
