"use strict";

/**
 * Account routing rules, offline.
 *
 * These assert the four rules taken from prodex's provider routing: hard
 * eligibility gates, deterministic scoring, session affinity, and no rotation
 * after a response has committed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const accounts = require("../lib/accounts");

const T0 = 1_700_000_000_000;

function doc(entries) {
  return accounts.normalizeDocument({ accounts: entries, affinity: {} }, "openai");
}

function account(id, extra) {
  return { id, label: id, kind: "key", keys: [{ id: "k1", secret: "s", enabled: true }], ...extra };
}

/* ----------------------------------------------------------------- hard gates */

test("a disabled account is never selected", () => {
  const document = doc([account("a1", { enabled: false }), account("a2")]);
  const picked = accounts.selectAccount(document, { now: T0 });
  assert.equal(picked.account.id, "a2");
  assert.deepEqual(picked.rejected, [{ id: "a1", reason: "disabled" }]);
});

test("a cooling-down account is skipped until its window passes", () => {
  const document = doc([account("a1", { cooldownUntil: T0 + 60_000 }), account("a2")]);
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a2");
  assert.deepEqual(accounts.selectAccount(document, { now: T0 }).rejected, [{ id: "a1", reason: "cooldown" }]);
  assert.equal(accounts.selectAccount(document, { now: T0 + 60_000 }).account.id, "a1");
});

test("an account out of quota is skipped until its reset", () => {
  const document = doc([
    account("a1", { quota: { remainingRequests: 0, limitRequests: 100, resetAt: T0 + 30_000 } }),
    account("a2"),
  ]);
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a2");
  assert.deepEqual(accounts.selectAccount(document, { now: T0 }).rejected, [{ id: "a1", reason: "exhausted" }]);
});

test("an account whose keys are all benched is skipped", () => {
  const document = doc([
    account("a1", { keys: [{ id: "k1", secret: "s", enabled: true, cooldownUntil: T0 + 10_000 }] }),
    account("a2"),
  ]);
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a2");
  assert.deepEqual(accounts.selectAccount(document, { now: T0 }).rejected, [{ id: "a1", reason: "no_keys" }]);
});

test("a key-based account with no keys is ineligible, an oauth one is not", () => {
  assert.equal(accounts.accountGate(account("a1", { keys: [] }), T0), "no_keys");
  assert.equal(accounts.accountGate(account("a2", { keys: [], kind: "oauth" }), T0), null);
});

test("no eligible account is reported, never an ineligible one", () => {
  const document = doc([account("a1", { enabled: false }), account("a2", { cooldownUntil: T0 + 1 })]);
  const picked = accounts.selectAccount(document, { now: T0 });
  assert.equal(picked.account, null);
  assert.equal(picked.reason, "none_eligible");
  assert.equal(picked.rejected.length, 2);
});

/* ------------------------------------------------------ deterministic scoring */

test("the least-used account wins, and ties break by oldest use then id", () => {
  const document = doc([
    account("a2", { assignedCount: 0, lastUsedAt: null }),
    account("a1", { assignedCount: 0, lastUsedAt: null }),
    account("a3", { assignedCount: 1, lastUsedAt: T0 - 1 }),
  ]);
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a1", "id breaks the tie");

  document.accounts[1].assignedCount = 2;
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a2", "fewest assignments wins");

  document.accounts[0].lastUsedAt = T0 - 5_000;
  document.accounts[0].assignedCount = 0;
  document.accounts[1].assignedCount = 0;
  assert.equal(accounts.selectAccount(document, { now: T0 }).account.id, "a1", "then least recently used");
});

test("the same state always produces the same decision", () => {
  const build = () =>
    doc([account("a1"), account("a2"), account("a3", { assignedCount: 4 })]);
  const first = accounts.selectAccount(build(), { now: T0 }).account.id;
  for (let index = 0; index < 5; index += 1) {
    assert.equal(accounts.selectAccount(build(), { now: T0 }).account.id, first);
  }
});

/* ---------------------------------------------------------------- affinity */

test("a session keeps its account while it stays eligible", () => {
  const document = doc([account("a1"), account("a2")]);
  const first = accounts.selectAccount(document, { now: T0, sessionId: "s1" });
  accounts.noteAssign(document, first.account.id, "s1", T0);

  // a2 would now score better, but the session must not be bounced around
  const second = accounts.selectAccount(document, { now: T0 + 1, sessionId: "s1" });
  assert.equal(second.account.id, first.account.id);
  assert.equal(second.pinned, true);
  assert.equal(second.reason, "affinity");
});

test("affinity is released when its account becomes ineligible", () => {
  const document = doc([account("a1"), account("a2")]);
  accounts.noteAssign(document, "a1", "s1", T0);
  document.accounts[0].cooldownUntil = T0 + 60_000;

  const picked = accounts.selectAccount(document, { now: T0 + 1, sessionId: "s1" });
  assert.equal(picked.account.id, "a2");
  assert.equal(picked.reason, "affinity_lost_rescored");
});

test("a session without a pin is scored normally", () => {
  const document = doc([account("a1", { assignedCount: 3 }), account("a2")]);
  const picked = accounts.selectAccount(document, { now: T0, sessionId: "other" });
  assert.equal(picked.account.id, "a2");
  assert.equal(picked.pinned, false);
});

test("clearing affinity forgets the session", () => {
  const document = doc([account("a1")]);
  accounts.noteAssign(document, "a1", "s1", T0);
  assert.equal(accounts.clearAffinity(document, "s1"), true);
  assert.equal(document.affinity.s1, undefined);
  assert.equal(accounts.clearAffinity(document, "s1"), false);
});

/* --------------------------------------------------- no mid-stream rotation */

test("after commit the pinned account is reused, not re-scored", () => {
  const document = doc([account("a1"), account("a2")]);
  accounts.noteAssign(document, "a1", "s1", T0);
  const picked = accounts.selectAccount(document, { now: T0 + 1, sessionId: "s1", committed: true });
  assert.equal(picked.account.id, "a1");
  assert.equal(picked.reason, "committed_affinity");
});

test("after commit an ineligible account is refused, never swapped", () => {
  const document = doc([account("a1"), account("a2")]);
  accounts.noteAssign(document, "a1", "s1", T0);
  document.accounts[0].cooldownUntil = T0 + 120_000;

  const picked = accounts.selectAccount(document, { now: T0 + 1, sessionId: "s1", committed: true });
  assert.equal(picked.account, null, "a2 must not be substituted mid-stream");
  assert.equal(picked.reason, "deny_no_midstream_rotate");
  assert.equal(picked.pinned, true);
});

/* ------------------------------------------------------------- outcomes */

test("a 429 benches the account with escalating backoff; success clears it", () => {
  const document = doc([account("a1")]);
  accounts.noteResult(document, "a1", { ok: false, status: 429 }, T0);
  const first = document.accounts[0].cooldownUntil - T0;
  assert.ok(first >= 60_000, `expected at least a minute, got ${first}`);

  const later = document.accounts[0].cooldownUntil + 1;
  accounts.noteResult(document, "a1", { ok: false, status: 429 }, later);
  assert.ok(document.accounts[0].cooldownUntil - later > first, "backoff grows");

  accounts.noteResult(document, "a1", { ok: true, status: 200 }, later);
  assert.equal(document.accounts[0].cooldownUntil, 0);
  assert.equal(document.accounts[0].backoffLevel, 0);
});

test("quota from an outcome is adopted for the next gate check", () => {
  const document = doc([account("a1")]);
  accounts.noteResult(
    document,
    "a1",
    { ok: true, status: 200, quota: { remainingRequests: 0, limitRequests: 10, resetAt: T0 + 60_000 } },
    T0,
  );
  assert.equal(accounts.accountGate(document.accounts[0], T0 + 1), "exhausted");
});

/* ------------------------------------------------------------- reporting */

test("the view reports state, readiness and pinned sessions", () => {
  const document = doc([
    account("a1"),
    account("a2", { cooldownUntil: T0 + 30_000 }),
    account("a3", { enabled: false }),
  ]);
  accounts.noteAssign(document, "a1", "s1", T0);
  const view = accounts.accountView(document, T0);
  assert.equal(view.total, 3);
  assert.equal(view.ready, 1);
  assert.equal(view.pinnedSessions, 1);
  assert.deepEqual(
    view.accounts.map((row) => row.state),
    ["ready", "cooldown", "disabled"],
  );
});

test("junk on disk normalises to an empty document", () => {
  const document = accounts.normalizeDocument({ accounts: "nope", affinity: { s1: "ghost" } }, "openai");
  assert.deepEqual(document.accounts, []);
  assert.deepEqual(document.affinity, {});
  assert.equal(document.providerId, "openai");
});

test("affinity for a vanished account is dropped on load", () => {
  const document = accounts.normalizeDocument(
    { accounts: [account("a1")], affinity: { s1: "a1", s2: "gone" } },
    "openai",
  );
  assert.deepEqual(document.affinity, { s1: "a1" });
});

/* ------------------------------------------------------- pool integration */

const poolLib = require("../lib/pool");

function seededPool(extra = {}) {
  return poolLib.normalizePool(
    {
      providerId: "p_one",
      keys: [
        { id: "k1", label: "alpha", secret: "AAAAAAAAAAAA1", enabled: true },
        { id: "k2", label: "beta", secret: "BBBBBBBBBBBB2", enabled: true },
      ],
      ...extra,
    },
    "p_one",
  );
}

test("a pool maps onto an accounts document, one account per key", () => {
  const pool = seededPool();
  pool.keys[1].cooldownUntil = 5_000;
  const document = accounts.documentFromPool(pool);

  assert.equal(document.providerId, "p_one");
  assert.deepEqual(document.accounts.map((account) => account.id), ["k1", "k2"]);
  // Eligibility parity: the benched key is gated, the healthy one is not.
  assert.equal(accounts.accountGate(document.accounts[0], 1_000), null);
  assert.equal(accounts.accountGate(document.accounts[1], 1_000), "cooldown");
  // Each account holds exactly its own credential.
  assert.equal(document.accounts[0].keys.length, 1);
  assert.equal(document.accounts[0].keys[0].id, "k1");
});

test("a session keeps its key while that key is eligible", () => {
  const pool = seededPool({ affinity: { s1: "k2" } });
  const route = accounts.routeSession(pool, { now: 1_000, sessionId: "s1" });
  assert.equal(route.keyId, "k2");
  assert.equal(route.reason, "affinity");
  assert.equal(route.pinned, true);
});

test("an ineligible pin refuses when committed, and steps aside otherwise", () => {
  const pool = seededPool({ affinity: { s1: "k2" } });
  pool.keys[1].cooldownUntil = 5_000;

  const committed = accounts.routeSession(pool, { now: 1_000, sessionId: "s1", committed: true });
  assert.equal(committed.keyId, null, "never rotates underneath a started response");
  assert.equal(committed.reason, "deny_no_midstream_rotate");

  const fresh = accounts.routeSession(pool, { now: 1_000, sessionId: "s1" });
  assert.equal(fresh.keyId, null);
  assert.equal(fresh.reason, "affinity_lost", "the caller may re-pick for a new request");
});

test("no session or no pin routes by score instead", () => {
  const pool = seededPool();
  assert.equal(accounts.routeSession(pool, { now: 1_000 }).reason, "no_session");
  assert.equal(accounts.routeSession(pool, { now: 1_000, sessionId: "s9" }).reason, "no_affinity");
});

test("pinning a session overwrites and stays bounded", () => {
  const pool = seededPool();
  accounts.pinSession(pool, "s1", "k1");
  accounts.pinSession(pool, "s1", "k2");
  assert.deepEqual(pool.affinity, { s1: "k2" });

  for (let index = 0; index < 10; index += 1) accounts.pinSession(pool, `s${index}`, "k1", 4);
  assert.equal(Object.keys(pool.affinity).length, 4, "bounded by the limit");
  assert.equal(pool.affinity.s9, "k1", "the newest pin survives");
});

test("pool normalization keeps only pins that point at a live key", () => {
  const pool = poolLib.normalizePool(
    {
      providerId: "p_one",
      keys: [{ id: "k1", secret: "AAAAAAAAAAAA1" }],
      affinity: { s1: "k1", s2: "deleted", s3: 42, "": "k1" },
    },
    "p_one",
  );
  assert.deepEqual(pool.affinity, { s1: "k1" });
});

test("committed routing without a proven pin refuses rather than scoring another account", () => {
  const document = accounts.normalizeDocument({ accounts: [account("a1")] }, "openai");
  const result = accounts.selectAccount(document, { now: T0, sessionId: "unknown", committed: true });
  assert.equal(result.account, null);
  assert.equal(result.reason, "deny_no_midstream_rotate");
});

test("prototype-like session IDs survive pinning, projection and committed routing", () => {
  const pool = require("../lib/pool").normalizePool({ providerId: "openai", keys: [{ id: "k1", secret: "fixture", enabled: true }] }, "openai");
  for (const sessionId of ["__proto__", "constructor", "toString"]) {
    assert.equal(accounts.pinSession(pool, sessionId, "k1"), true);
    assert.equal(Object.hasOwn(pool.affinity, sessionId), true);
    assert.equal(Object.hasOwn(accounts.documentFromPool(pool).affinity, sessionId), true);
    assert.equal(accounts.routeSession(pool, { now: T0, sessionId, committed: true }).keyId, "k1");
  }
  const doc = accounts.normalizeDocument({ accounts: [account("a1")], affinity: JSON.parse('{"__proto__":"a1"}') }, "openai");
  assert.equal(Object.hasOwn(doc.affinity, "__proto__"), true);
  assert.equal(accounts.selectAccount(doc, { now: T0, sessionId: "__proto__", committed: true }).account.id, "a1");
  accounts.noteAssign(doc, "a1", "constructor", T0);
  assert.equal(Object.hasOwn(doc.affinity, "constructor"), true);
});
