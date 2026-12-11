"use strict";

/**
 * Recovery bookkeeping in the rotation engine.
 *
 * Three ways the pool could pick the wrong key or promise the wrong deadline:
 *
 *   1. A `retry-after` header is server input. It was applied without a ceiling,
 *      so one absurd value ("retry in 400 days") took a key out of service for a
 *      year even though the local cap is six hours.
 *   2. A key is benched by *either* gate (cooldown, quota reset), so it recovers at
 *      the later of the two. The degraded pick sorted on `cooldownUntil` alone, so
 *      a key cooling for one minute while out of budget until tomorrow looked like
 *      the soonest to recover — and that is the key the panel then highlighted.
 *   3. Round robin resumed at `ordered[0]` when the cursor was not eligible, which
 *      restarted the rotation from the top every time a key in the middle was
 *      benched: the first keys were served again and again while the later ones
 *      waited.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../lib/pool");

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

function key(id, overrides = {}) {
  return pool.normalizeKey(
    {
      id,
      label: id,
      secret: `sk-fixture-${id}-000000`,
      weight: 1,
      enabled: true,
      createdAt: NOW - 10 * MINUTE,
      ...overrides,
    },
    0,
  );
}

function makePool(keys) {
  return pool.normalizePool({ version: 1, providerId: "fixture", strategy: "round_robin", keys }, "fixture");
}

test("an advertised retry window is clamped to the local maximum cooldown", () => {
  const poolDoc = makePool([key("k1")]);
  const year = 365 * 24 * 60 * MINUTE;
  pool.noteResult(poolDoc, "k1", { ok: false, status: 429, retryAfterMs: year }, NOW);

  const benched = poolDoc.keys[0];
  assert.ok(benched.cooldownUntil > NOW, "the key is benched");
  assert.equal(
    benched.cooldownUntil - NOW,
    pool.MAX_COOLDOWN_MS,
    "a server-supplied retry window cannot outrun the documented ceiling",
  );
});

test("the degraded pick uses the same recovery deadline as the outlook", () => {
  const poolDoc = makePool([
    // Cooling for a minute, and nothing else in the way: usable again in a minute.
    key("k1", { cooldownUntil: NOW + MINUTE }),
    // Cooling for ten seconds but out of budget until tomorrow, so it is benched
    // for a day — the two gates are not alternatives.
    key("k2", {
      cooldownUntil: NOW + 10_000,
      quota: { remainingRequests: 0, resetAt: NOW + 24 * 60 * MINUTE },
    }),
  ]);

  const selection = pool.selectKey(poolDoc, NOW);
  assert.equal(selection.degraded, true);
  assert.equal(selection.key.id, "k1", "the key that really recovers first is the one handed back");
  assert.equal(
    pool.recoveryDeadline(poolDoc.keys[0], NOW),
    NOW + MINUTE,
    "the deadline of the cooling key is its cooldown",
  );
  assert.equal(
    pool.recoveryDeadline(poolDoc.keys[1], NOW),
    NOW + 24 * 60 * MINUTE,
    "and the deadline of the out-of-budget key is its reset, not its shorter cooldown",
  );
  assert.equal(
    pool.recoveryOutlook(poolDoc, NOW).nextAt,
    NOW + MINUTE,
    "the refusal message quotes the same deadline the pick was made on",
  );
});

test("round robin resumes after the cursor instead of restarting at the first key", () => {
  const poolDoc = makePool([
    key("k1", { createdAt: NOW - 40 * MINUTE }),
    key("k2", { createdAt: NOW - 30 * MINUTE }),
    key("k3", { createdAt: NOW - 20 * MINUTE }),
    key("k4", { createdAt: NOW - 10 * MINUTE }),
  ]);
  // The last request used k3; k3 has since been benched.
  poolDoc.cursor = "k3";
  poolDoc.keys[2].cooldownUntil = NOW + 5 * MINUTE;

  const selection = pool.selectKey(poolDoc, NOW);
  assert.equal(selection.degraded, false);
  assert.equal(selection.key.id, "k4", "the rotation continues past the benched cursor");

  pool.noteAssign(poolDoc, "k4", NOW);
  assert.equal(pool.selectKey(poolDoc, NOW).key.id, "k1", "and wraps to the first key from there");
});

test("round robin with a cursor and no eligible key after it wraps to the first", () => {
  const poolDoc = makePool([key("k1"), key("k2"), key("k3")]);
  poolDoc.cursor = "k3";
  poolDoc.keys[2].cooldownUntil = NOW + 5 * MINUTE;
  // k1 and k2 are eligible, and both sort before the cursor: the rotation wraps.
  assert.equal(pool.selectKey(poolDoc, NOW).key.id, "k1");
});
