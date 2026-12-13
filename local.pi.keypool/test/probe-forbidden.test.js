"use strict";

/**
 * A 403 from the probe endpoint is not a credential refusal.
 *
 * The probe is `GET {baseUrl}/models` (lib/probe.js), and the plugin's premise was
 * that this answer tells it "whether the credential is accepted". For a vendor that
 * gates its model list — NVIDIA's `integrate.api.nvidia.com/v1/models` answers 403
 * for keys that still serve inference, which the host performs and this plugin never
 * sees — that premise is wrong. `403` landed in `classifyStatus`'s `auth` class, the
 * key was benched for fifteen minutes with exponential backoff, and
 * `keyHealth`/`DEAD_STATUSES` painted it "dead", which is what the panel renders as
 * the red "Rejected" badge (renderer/panel.js:492). Four working NVIDIA keys were
 * removed from rotation by a probe that had only learned "this key may not list
 * models".
 *
 * A dead key is one whose credential was *refused*: 401. Everything weaker than that
 * is evidence about the endpoint, not about the key.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../lib/pool");
const accounts = require("../lib/accounts");
const probe = require("../lib/probe");
const presets = require("../lib/presets");

const T0 = 1_700_000_000_000;
const NVIDIA_KEY = "nvapi-FIXTURE-not-a-real-key-0001";

/**
 * The exact badge predicate the panel uses (renderer/panel.js:492-496), mirrored
 * here so this suite fails if the view ever hands the panel something it would
 * paint as "Rejected". The renderer is unchanged by this fix: it keys off
 * `health` and the status, and it is the *classification* that was wrong.
 */
function panelPaintsRejected(row) {
  return row.health === "dead" && Boolean(row.lastOutcome) && (row.lastOutcome.status === 401 || row.lastOutcome.status === 403);
}

function nvidiaPool() {
  return pool.normalizePool({ providerId: "nvidia", keys: [{ id: "k1", secret: NVIDIA_KEY }] }, "nvidia");
}

test("a 403 from the probe endpoint does not mark a key dead", () => {
  const value = nvidiaPool();
  pool.noteResult(value, "k1", { ok: false, status: 403, message: "This key is not allowed to list models (403)." }, T0);

  const row = pool.poolView(value, T0 + 1_000).keys[0];
  assert.notEqual(row.health, "dead", "a 403 is not a refused credential");
  assert.equal(row.health, "ok");
  assert.notEqual(row.state, "cooldown", "the key is ready for the host to use");
});

test("a 403 does not bench the key, so it stays in rotation", () => {
  const value = nvidiaPool();
  pool.noteResult(value, "k1", { ok: false, status: 403 }, T0);

  assert.equal(value.keys[0].cooldownUntil, 0, "no cooldown was imposed");
  assert.equal(value.keys[0].backoffLevel, 0, "no backoff level was raised");
  const pick = pool.selectKey(value, T0 + 1_000);
  assert.equal(pick.key.id, "k1", "the key still serves requests");
  assert.equal(pick.degraded, false);
  // The probe's finding is recorded, not thrown away.
  assert.equal(value.keys[0].lastOutcome.status, 403);
});

test("the panel does not paint a 403 as Rejected", () => {
  const value = nvidiaPool();
  pool.noteResult(value, "k1", { ok: false, status: 403, message: "This key is not allowed to list models (403)." }, T0);

  const row = pool.poolView(value, T0 + 1_000).keys[0];
  assert.equal(panelPaintsRejected(row), false, "the row must not reach the panel's red Rejected badge");
});

test("a 401 still marks the key dead, benches it, and still paints Rejected", () => {
  const value = nvidiaPool();
  pool.noteResult(value, "k1", { ok: false, status: 401, message: "The provider rejected this key (401)." }, T0);

  const undecided = pool.poolView(value, T0 + 1_000);
  assert.equal(undecided.keys[0].health, "dead");
  assert.equal(panelPaintsRejected(undecided.keys[0]), true, "the Rejected badge is unchanged for a refused credential");
  assert.equal(value.keys[0].cooldownUntil - T0, pool.BASE_COOLDOWN_MS.auth, "still the documented auth cooldown");
  assert.equal(pool.selectKey(value, T0 + 1_000).degraded, true);
  assert.equal(pool.classifyStatus(401), "auth");
});

test("the 403 answer is classified as its own class, not as an auth failure", () => {
  assert.equal(pool.classifyStatus(403), "forbidden");
  assert.notEqual(pool.classifyStatus(403), "auth");
});

test("a probe that answers 403 reports the refused model list, not a refused key", async () => {
  const result = await probe.probeKey({
    preset: presets.getPreset("nvidia"),
    secret: NVIDIA_KEY,
    fetch: async () => ({ status: 403, headers: {}, bodyText: JSON.stringify({ detail: "forbidden" }) }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.match(result.message, /list models/i);
  assert.doesNotMatch(result.message, /rejected this key/i);
});

test("the account layer benches a 403 the same way the pool does", () => {
  const document = accounts.normalizeDocument(
    { providerId: "nvidia", accounts: [{ id: "a1", keys: [{ id: "k1", secret: NVIDIA_KEY }] }] },
    "nvidia",
  );
  accounts.noteResult(document, "a1", { ok: false, status: 403 }, T0);

  const view = accounts.accountView(document, T0 + 1_000).accounts[0];
  assert.equal(view.state, "ready", "a 403 does not gate the account");
  assert.equal(document.accounts[0].cooldownUntil, 0);
  assert.equal(document.accounts[0].backoffLevel, 0);
  assert.equal(view.lastOutcome.status, 403);
});

test("an operator-reported 403 does not disable a key", () => {
  const value = nvidiaPool();
  // reportFailure passes `disable` only for a 401; make the same call the panel makes.
  pool.noteResult(value, "k1", { ok: false, status: 403, message: "Reported from the panel" }, T0);
  assert.equal(value.keys[0].enabled, true);
});
