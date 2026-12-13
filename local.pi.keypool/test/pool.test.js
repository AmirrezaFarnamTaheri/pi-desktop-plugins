"use strict";

/**
 * Offline checks for the rotation engine, the rate-limit parser and the probe
 * builder. Run with `node --test test/` — nothing here touches the network, the
 * clock or the filesystem.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../lib/pool");
const ratelimit = require("../lib/ratelimit");
const probe = require("../lib/probe");
const presets = require("../lib/presets");

const T0 = 1_700_000_000_000;

function poolWithKeys(count, strategy) {
  const value = pool.emptyPool("openai");
  value.strategy = strategy || "round_robin";
  for (let index = 0; index < count; index += 1) {
    pool.addKey(
      value,
      { label: `key ${index + 1}`, secret: `sk-test-${String(index + 1).padStart(8, "0")}` },
      T0 + index,
    );
  }
  return value;
}

/* ------------------------------------------------------------------ selection */

test("round robin visits every key in turn and wraps", () => {
  const value = poolWithKeys(3);
  const seen = [];
  for (let step = 0; step < 7; step += 1) {
    const selection = pool.selectKey(value, T0 + 10_000 + step);
    seen.push(selection.key.id);
    pool.noteAssign(value, selection.key.id, T0 + 10_000 + step);
  }
  assert.deepEqual(seen, ["k1", "k2", "k3", "k1", "k2", "k3", "k1"]);
});

test("a twelve-key pool rotates in numeric order, not string order", () => {
  // `k1, k10, k11, k12, k2, …` is what a `localeCompare` sort produced: every key
  // still got its turn, but the log and the assignment column looked scrambled.
  // Every key created at the same instant, so the id comparison is the only thing
  // that decides the order.
  const value = pool.emptyPool("openai");
  value.strategy = "round_robin";
  for (let index = 0; index < 12; index += 1) {
    pool.addKey(value, { label: `key ${index + 1}`, secret: `sk-test-${String(index + 1).padStart(8, "0")}` }, T0);
  }
  const seen = [];
  for (let step = 0; step < 13; step += 1) {
    const selection = pool.selectKey(value, T0 + 10_000 + step);
    seen.push(selection.key.id.replace(/^k/, ""));
    pool.noteAssign(value, selection.key.id, T0 + 10_000 + step);
  }
  assert.deepEqual(seen, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "1"]);
  // And the comparison itself treats the suffix as a number.
  assert.ok(pool.compareKeyIds("k2", "k10") < 0);
  assert.ok(pool.compareKeyIds("k10", "k2") > 0);
  assert.equal(pool.compareKeyIds("k7", "k7"), 0);
});

test("least_used prefers the key with fewer assignments", () => {
  const value = poolWithKeys(3, "least_used");
  pool.noteAssign(value, "k1", T0);
  pool.noteAssign(value, "k1", T0);
  pool.noteAssign(value, "k2", T0);
  const selection = pool.selectKey(value, T0 + 1);
  assert.equal(selection.key.id, "k3");
});

test("least_recently_used prefers the key that has waited longest", () => {
  const value = poolWithKeys(3, "least_recently_used");
  value.keys[0].lastUsedAt = T0 + 500;
  value.keys[1].lastUsedAt = T0 + 100;
  value.keys[2].lastUsedAt = T0 + 900;
  const selection = pool.selectKey(value, T0 + 1_000);
  assert.equal(selection.key.id, "k2");
});

test("weighted respects key weights", () => {
  const value = poolWithKeys(2, "weighted");
  value.keys[0].weight = 3;
  value.keys[1].weight = 1;
  // A ticket of 0.1 lands in the heavy key, 0.9 in the light one.
  assert.equal(pool.selectKey(value, T0, { random: () => 0.1 }).key.id, "k1");
  assert.equal(pool.selectKey(value, T0, { random: () => 0.9 }).key.id, "k2");
});

test("a disabled key is never selected", () => {
  const value = poolWithKeys(2);
  pool.updateKey(value, "k1", { enabled: false }, T0);
  for (let step = 0; step < 4; step += 1) {
    assert.equal(pool.selectKey(value, T0 + step).key.id, "k2");
  }
});

test("no enabled keys at all yields no selection", () => {
  const value = poolWithKeys(2);
  pool.updateKey(value, "k1", { enabled: false }, T0);
  pool.updateKey(value, "k2", { enabled: false }, T0);
  const selection = pool.selectKey(value, T0);
  assert.equal(selection.key, null);
  assert.equal(selection.reason, "no_keys");
});

/* ------------------------------------------------------------------ cooldowns */

test("a 429 benches the key and backoff doubles on repetition", () => {
  const value = poolWithKeys(2);
  pool.noteResult(value, "k1", { ok: false, status: 429 }, T0);
  const first = value.keys[0].cooldownUntil - T0;
  assert.ok(first >= 60_000, `expected at least a minute, got ${first}`);
  assert.equal(value.keys[0].backoffLevel, 1);

  // A second failure after the window makes the next wait longer.
  const later = value.keys[0].cooldownUntil + 1;
  pool.noteResult(value, "k1", { ok: false, status: 429 }, later);
  const second = value.keys[0].cooldownUntil - later;
  assert.ok(second > first, `expected backoff to grow: ${second} vs ${first}`);
});

test("Retry-After wins when it is longer than the local guess", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 429, retryAfterMs: 90_000 }, T0);
  assert.equal(value.keys[0].cooldownUntil - T0, 90_000);
});

test("a very short Retry-After cannot pin the pool into a hot loop", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 429, retryAfterMs: 500 }, T0);
  assert.ok(value.keys[0].cooldownUntil - T0 >= 60_000);
});

test("an auth failure benches the key for at least fifteen minutes", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 401 }, T0);
  assert.ok(value.keys[0].cooldownUntil - T0 >= 15 * 60_000);
});

test("a success clears the cooldown and the backoff level", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 500 }, T0);
  assert.ok(value.keys[0].cooldownUntil > T0);
  pool.noteResult(value, "k1", { ok: true, status: 200 }, T0 + 1_000);
  assert.equal(value.keys[0].cooldownUntil, 0);
  assert.equal(value.keys[0].backoffLevel, 0);
});

test("when every key is benched the pool still answers, flagged degraded", () => {
  const value = poolWithKeys(2);
  pool.noteResult(value, "k1", { ok: false, status: 429 }, T0);
  pool.noteResult(value, "k2", { ok: false, status: 429 }, T0 + 1);
  const selection = pool.selectKey(value, T0 + 2);
  assert.equal(selection.degraded, true);
  assert.equal(selection.reason, "all_benched");
  assert.ok(selection.key);
});

test("a benched key becomes eligible again once its window passes", () => {
  const value = poolWithKeys(2);
  pool.noteResult(value, "k1", { ok: false, status: 429 }, T0);
  const until = value.keys[0].cooldownUntil;
  assert.equal(pool.isEligible(value.keys[0], until - 1), false);
  assert.equal(pool.isEligible(value.keys[0], until), true);
});

/* --------------------------------------------------------------- quotas */

test("a key with no requests left is skipped until its window resets", () => {
  const value = poolWithKeys(2);
  pool.noteResult(
    value,
    "k1",
    { ok: true, status: 200, quota: { remainingRequests: 0, limitRequests: 100, resetAt: T0 + 60_000 } },
    T0,
  );
  assert.equal(pool.selectKey(value, T0 + 1).key.id, "k2");
  assert.equal(pool.selectKey(value, T0 + 90_000).key.id, "k1");
});

test("a zero remainder without a reset time is informational, not a bench", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: true, status: 200, quota: { remainingRequests: 0 } }, T0);
  assert.equal(pool.quotaExhausted(value.keys[0], T0 + 1), false);
  assert.equal(pool.selectKey(value, T0 + 1).key.id, "k1");
});

test("remaining share is computed for the panel", () => {
  const value = poolWithKeys(1);
  pool.noteResult(
    value,
    "k1",
    { ok: true, status: 200, quota: { remainingRequests: 25, limitRequests: 100 } },
    T0,
  );
  const view = pool.poolView(value, T0 + 1);
  assert.equal(view.keys[0].remainingShare, 25);
});

/* ------------------------------------------------------------------ editing */

test("addKey rejects short and duplicate secrets", () => {
  const value = poolWithKeys(1);
  assert.throws(() => pool.addKey(value, { secret: "short" }, T0), /at least/);
  assert.throws(
    () => pool.addKey(value, { secret: "sk-test-00000001" }, T0),
    /already in the pool/,
  );
});

test("addKey keeps ids monotonic after a removal", () => {
  const value = poolWithKeys(3);
  pool.removeKey(value, "k3");
  const added = pool.addKey(value, { secret: "sk-test-99999999" }, T0);
  assert.equal(added.id, "k4");
});

test("removing the cursor key resets the round-robin cursor", () => {
  const value = poolWithKeys(2);
  pool.noteAssign(value, "k2", T0);
  assert.equal(value.cursor, "k2");
  pool.removeKey(value, "k2");
  assert.equal(value.cursor, null);
  assert.equal(pool.selectKey(value, T0).key.id, "k1");
});

test("re-enabling a key clears its penalty", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 429 }, T0);
  pool.updateKey(value, "k1", { enabled: false }, T0);
  pool.updateKey(value, "k1", { enabled: true }, T0 + 1);
  assert.equal(value.keys[0].cooldownUntil, 0);
  assert.equal(pool.selectKey(value, T0 + 2).key.id, "k1");
});

test("a pasted batch splits on commas, semicolons and new lines", () => {
  const batch = pool.parseKeyBatch("sk-a1, sk-b2;sk-c3\nsk-d4\r\n  sk-e5  ");
  assert.deepEqual(batch.secrets, ["sk-a1", "sk-b2", "sk-c3", "sk-d4", "sk-e5"]);
  assert.equal(batch.duplicates, 0);
  assert.equal(batch.truncated, false);
});

test("a batch drops repeats and refuses to grow without a bound", () => {
  const batch = pool.parseKeyBatch("same, same, same");
  assert.deepEqual(batch.secrets, ["same"]);
  assert.equal(batch.duplicates, 2, "repeats are counted so the UI can say why the count is lower");

  const many = Array.from({ length: pool.MAX_BATCH_KEYS + 5 }, (_, index) => `key-${index}`).join(",");
  const capped = pool.parseKeyBatch(many);
  assert.equal(capped.secrets.length, pool.MAX_BATCH_KEYS);
  assert.equal(capped.truncated, true);
});

test("an empty paste yields no keys", () => {
  for (const value of ["", "   ", ",,,", "\n\n", null, undefined, 42]) {
    const batch = pool.parseKeyBatch(value);
    assert.deepEqual(batch.secrets, [], `for ${JSON.stringify(value)}`);
  }
});

test("maskSecret returns a digest of the key, not a slice of it", () => {
  const secret = "sk-live-abcdefghijklmnop";
  const masked = pool.maskSecret(secret);
  // A fixed, self-describing shape: nothing in it comes from the key.
  assert.match(masked, /^sha256:[0-9a-f]{6}$/);
  assert.ok(!masked.includes("sk-"), "not even the prefix the old mask kept");
  assert.ok(!masked.includes("mnop"), "and not the suffix either");
  // Every four-character run of the secret is absent, which is the property that
  // makes this a mask rather than a hint.
  for (let index = 0; index + 4 <= secret.length; index += 1) {
    assert.ok(!masked.includes(secret.slice(index, index + 4)), `mask leaked ${secret.slice(index, index + 4)}`);
  }

  // Stable identity: same secret, same digest, across calls and instances.
  assert.equal(pool.maskSecret(secret), masked);
  // Two different keys of one pool must not look alike.
  assert.notEqual(pool.maskSecret("sk-live-abcdefghijklmnoq"), masked);
  // A short key is masked exactly like a long one: the length is not disclosed,
  // and neither is the fact that it is short.
  assert.match(pool.maskSecret("abcdefgh"), /^sha256:[0-9a-f]{6}$/);
  assert.equal(pool.maskSecret(""), "");
});

test("normalizePool survives junk on disk", () => {
  const value = pool.normalizePool({ keys: "nope", strategy: 42 }, "openai");
  assert.deepEqual(value.keys, []);
  assert.equal(value.strategy, "round_robin");
  assert.equal(value.providerId, "openai");
});

test("normalizePool clamps weights and drops unknown keys count", () => {
  const value = pool.normalizePool(
    { keys: [{ id: "k1", secret: "s", weight: 999 }, { id: "k2", secret: "t", weight: 0 }] },
    "openai",
  );
  assert.equal(value.keys[0].weight, pool.MAX_WEIGHT);
  assert.equal(value.keys[1].weight, 1);
});

/* -------------------------------------------------------------- rate limits */

test("duration strings from the OpenAI style headers", () => {
  assert.equal(ratelimit.parseDurationMs("1.2s"), 1_200);
  assert.equal(ratelimit.parseDurationMs("6m0s"), 360_000);
  assert.equal(ratelimit.parseDurationMs("1h2m3s"), 3_723_000);
  assert.equal(ratelimit.parseDurationMs("500ms"), 500);
  assert.equal(ratelimit.parseDurationMs("2m"), 120_000);
  assert.equal(ratelimit.parseDurationMs("nonsense"), null);
  assert.equal(ratelimit.parseDurationMs("1s junk"), null);
});

test("epoch seconds and ISO timestamps both normalise to milliseconds", () => {
  assert.equal(ratelimit.parseTimestampMs("1700000000"), 1_700_000_000_000);
  assert.equal(ratelimit.parseTimestampMs("1700000000000"), 1_700_000_000_000);
  assert.equal(ratelimit.parseTimestampMs("2023-11-14T22:13:20Z"), 1_700_000_000_000);
});

test("OpenAI request budget headers are read", () => {
  const quota = ratelimit.extractQuota(
    {
      "x-ratelimit-limit-requests": "500",
      "x-ratelimit-remaining-requests": "499",
      "x-ratelimit-reset-requests": "6m0s",
      "retry-after": "30",
    },
    T0,
  );
  assert.equal(quota.limitRequests, 500);
  assert.equal(quota.remainingRequests, 499);
  assert.equal(quota.resetAt, T0 + 360_000);
  assert.equal(quota.retryAfterMs, 30_000);
});

test("Anthropic token headers are read", () => {
  const quota = ratelimit.extractQuota(
    {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "7",
      "anthropic-ratelimit-tokens-limit": "40000",
      "anthropic-ratelimit-tokens-remaining": "12000",
    },
    T0,
  );
  assert.equal(quota.limitRequests, 50);
  assert.equal(quota.remainingRequests, 7);
  assert.equal(quota.limitTokens, 40_000);
  assert.equal(quota.remainingTokens, 12_000);
});

test("Retry-After may be an HTTP date", () => {
  const quota = ratelimit.extractQuota({ "retry-after": "Tue, 14 Nov 2023 22:14:20 GMT" }, T0);
  // T0 is 22:13:20Z, so the advertised instant is one minute out.
  assert.equal(quota.retryAfterMs, 60_000);
});

test("missing headers yield an empty but well-formed quota", () => {
  const quota = ratelimit.extractQuota({}, T0);
  assert.deepEqual(quota, {
    limitRequests: null,
    remainingRequests: null,
    resetAt: null,
    limitTokens: null,
    remainingTokens: null,
    retryAfterMs: null,
  });
});

/* -------------------------------------------------------------------- probes */

test("probe requests never put a credential in the URL", () => {
  for (const preset of presets.PRESETS) {
    const request = probe.buildProbeRequest(preset, "sk-secret-value");
    assert.ok(!request.url.includes("sk-secret-value"), `${preset.id} leaked the key into its URL`);
    assert.ok(
      Object.values(request.headers).some((value) => String(value).includes("sk-secret-value")),
      `${preset.id} did not send the key in a header`,
    );
  }
});

test("probe auth matches the provider's protocol", () => {
  const anthropic = probe.buildProbeRequest(presets.getPreset("anthropic"), "sk-ant");
  assert.equal(anthropic.headers["x-api-key"], "sk-ant");
  assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic.url, "https://api.anthropic.com/v1/models");

  const google = probe.buildProbeRequest(presets.getPreset("google"), "AIza");
  assert.equal(google.headers["x-goog-api-key"], "AIza");
  assert.equal(google.url, "https://generativelanguage.googleapis.com/v1beta/models");

  const openai = probe.buildProbeRequest(presets.getPreset("openai"), "sk-openai");
  assert.equal(openai.headers.authorization, "Bearer sk-openai");
  assert.equal(openai.url, "https://api.openai.com/v1/models");
});

test("a healthy probe result is ok and carries the quota", async () => {
  const result = await probe.probeKey({
    preset: presets.getPreset("openai"),
    secret: "sk-test",
    now: T0,
    fetch: async () => ({
      status: 200,
      headers: { "x-ratelimit-remaining-requests": "12", "x-ratelimit-limit-requests": "60" },
      bodyText: "{}",
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.quota.remainingRequests, 12);
});

test("insufficient_quota on a 429 is remapped to 402", async () => {
  const result = await probe.probeKey({
    preset: presets.getPreset("openai"),
    secret: "sk-test",
    now: T0,
    fetch: async () => ({
      status: 429,
      headers: {},
      bodyText: JSON.stringify({ error: { code: "insufficient_quota" } }),
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 402);
  assert.match(result.message, /out of credit/);
});

test("a network failure is reported, not thrown", async () => {
  const result = await probe.probeKey({
    preset: presets.getPreset("openai"),
    secret: "sk-test",
    now: T0,
    fetch: async () => {
      throw new Error("socket hang up");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.match(result.message, /socket hang up/);
});

test("probe without a fetch implementation degrades quietly", async () => {
  const result = await probe.probeKey({ preset: presets.getPreset("openai"), secret: "sk", fetch: null });
  assert.equal(result.ok, false);
  assert.match(result.message, /net\.fetch/);
});

/* -------------------------------------------------------- rotation end-to-end */

test("a failing key is skipped and recovers after its cooldown", () => {
  const value = poolWithKeys(2);
  const first = pool.selectKey(value, T0);
  pool.noteAssign(value, first.key.id, T0);
  pool.noteResult(value, first.key.id, { ok: false, status: 429, retryAfterMs: 30_000 }, T0);

  // The other key carries the traffic while the first waits.
  for (let step = 1; step <= 3; step += 1) {
    const selection = pool.selectKey(value, T0 + step * 1_000);
    assert.equal(selection.key.id, "k2");
  }

  const view = pool.poolView(value, T0 + 5_000);
  assert.equal(view.ready, 1);
  assert.equal(view.benched, 1);
  assert.equal(view.keys.find((row) => row.id === "k1").state, "cooldown");

  // Past the cooldown the pool uses both keys again.
  const later = value.keys[0].cooldownUntil + 1;
  const after = pool.selectKey(value, later);
  assert.ok(after.key.id === "k1" || after.key.id === "k2");
  assert.equal(pool.isEligible(value.keys[0], later), true);
});

/* ------------------------------------------------------------- key health */

test("health is green when working, orange when benched, red when rejected", () => {
  const now = 1_000_000;
  assert.equal(pool.keyHealth({ enabled: true, lastOutcome: null }, "ready", now), "ok");
  assert.equal(pool.keyHealth({ enabled: true }, "cooldown", now), "cooldown");
  assert.equal(pool.keyHealth({ enabled: true }, "exhausted", now), "cooldown");
  assert.equal(pool.keyHealth({ enabled: false }, "disabled", now), "dead");
  // A refused credential is dead: no amount of waiting brings it back.
  assert.equal(pool.keyHealth({ enabled: true, lastOutcome: { status: 401 } }, "ready", now), "dead");
  // A 403 is not that: the key may not list models on this endpoint, while the
  // host's own inference request is the one that decides whether it works.
  assert.equal(pool.keyHealth({ enabled: true, lastOutcome: { status: 403 } }, "ready", now), "ok");
  // A 429 is a throttle, not a dead key.
  assert.equal(pool.keyHealth({ enabled: true, lastOutcome: { status: 429 } }, "cooldown", now), "cooldown");
});

test("the view carries a health count and a per-key health", () => {
  const now = Date.now();
  const value = pool.normalizePool(
    {
      providerId: "p_health",
      keys: [
        { id: "k1", secret: "AAAAAAAAAAAA1" },
        { id: "k2", secret: "BBBBBBBBBBBB2", cooldownUntil: now + 60_000 },
        { id: "k3", secret: "CCCCCCCCCCCC3", enabled: false },
      ],
    },
    "p_health",
  );
  const view = pool.poolView(value, now);
  assert.deepEqual(view.health, { ok: 1, cooldown: 1, dead: 1 });
  assert.deepEqual(view.keys.map((row) => row.health), ["ok", "cooldown", "dead"]);
  assert.equal(view.total, 3);
  assert.equal(view.ready, 1);
});


test("an unmeasured budget stays unknown instead of becoming zero", () => {
  // Number(null) === 0, so a naive coercion invents an empty budget for a key
  // nobody has probed. Absent must survive as null.
  const quota = pool.normalizeQuota({ remainingRequests: null, limitRequests: null });
  assert.equal(quota.remainingRequests, null);
  assert.equal(quota.limitRequests, null);

  const value = pool.normalizePool(
    { providerId: "p_q", keys: [{ id: "k1", secret: "AAAAAAAAAAAA1" }] },
    "p_q",
  );
  const view = pool.poolView(value, Date.now());
  assert.equal(view.keys[0].quota.remainingRequests, null);
  assert.equal(view.keys[0].remainingShare, null);
  // A real zero is still a zero: out of budget is information, not absence.
  const exhausted = pool.normalizeQuota({ remainingRequests: 0, limitRequests: 100 });
  assert.equal(exhausted.remainingRequests, 0);
});

test("editing a key can replace its secret, and rejects a too-short one", () => {
  const value = pool.normalizePool(
    { providerId: "p_e", keys: [{ id: "k1", label: "old", secret: "AAAAAAAAAAAA1", cooldownUntil: 9e15, backoffLevel: 3 }] },
    "p_e",
  );
  pool.updateKey(value, "k1", { label: "new", secret: "BBBBBBBBBBBB2" }, Date.now());
  const key = value.keys[0];
  assert.equal(key.label, "new");
  assert.equal(key.secret, "BBBBBBBBBBBB2");
  assert.equal(key.cooldownUntil, 0, "a fresh credential carries no old penalty");
  assert.equal(key.backoffLevel, 0);

  assert.throws(() => pool.updateKey(value, "k1", { secret: "short" }, Date.now()), /at least/);
  assert.equal(value.keys[0].secret, "BBBBBBBBBBBB2", "a rejected edit leaves the key alone");

  // A label-only edit must not touch the credential.
  pool.updateKey(value, "k1", { label: "renamed" }, Date.now());
  assert.equal(value.keys[0].secret, "BBBBBBBBBBBB2");
});

test("a space-separated paste splits too, because a key never contains a space", () => {
  const batch = pool.parseKeyBatch("sk-aaa111 sk-bbb222\tsk-ccc333");
  assert.deepEqual(batch.secrets, ["sk-aaa111", "sk-bbb222", "sk-ccc333"]);

  // One key, wrapped in padding, stays one key.
  assert.deepEqual(pool.parseKeyBatch("  sk-only-one  ").secrets, ["sk-only-one"]);
});

test("a server cooldown longer than the local backoff cap is preserved", () => {
  const value = poolWithKeys(1);
  pool.noteResult(value, "k1", { ok: false, status: 429, retryAfterMs: 36_000_000 }, T0);
  assert.ok(value.keys[0].cooldownUntil >= T0 + 36_000_000);
});

test("re-adopting a duplicate credential preserves stricter eligibility without double-counting", () => {
  const target = poolWithKeys(1);
  const old = poolWithKeys(1);
  pool.noteAssign(old, "k1", T0);
  pool.noteResult(old, "k1", { ok: false, status: 429, retryAfterMs: 120_000, quota: { remainingRequests: 0, resetAt: T0 + 300_000 } }, T0);
  old.keys[0].enabled = false;
  const first = pool.adoptKey(target, old.keys[0], T0);
  const second = pool.adoptKey(target, old.keys[0], T0);
  assert.deepEqual(first, { added: false, changed: true });
  assert.deepEqual(second, { added: false, changed: false });
  assert.equal(target.keys.length, 1);
  assert.equal(target.keys[0].assignedCount, 1);
  assert.equal(target.keys[0].enabled, false);
  assert.ok(target.keys[0].cooldownUntil >= T0 + 300_000);
  assert.equal(target.keys[0].quota.remainingRequests, 0);
});

test("resubmitting the same credential is not a new identity or a cooldown reset", () => {
  const target = poolWithKeys(1);
  target.affinity = { session: "k1" };
  pool.noteResult(target, "k1", { ok: false, status: 429, retryAfterMs: 120_000 }, T0);
  const previous = target.keys[0].cooldownUntil;
  pool.updateKey(target, "k1", { secret: target.keys[0].secret }, T0 + 1);
  assert.equal(target.keys[0].cooldownUntil, previous);
  assert.equal(target.affinity.session, "k1");
  pool.removeKey(target, "k1");
  assert.deepEqual(target.affinity, {});
});
