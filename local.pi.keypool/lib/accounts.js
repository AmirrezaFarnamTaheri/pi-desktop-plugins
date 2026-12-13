"use strict";

/**
 * Account-level routing.
 *
 * A *key* is one credential string. An *account* is the thing a credential
 * belongs to: one login, one quota, one cooldown, its own model list. The pool
 * already rotated keys inside a provider; this layer rotates whole accounts, and
 * keeps a session attached to the account that served it.
 *
 * The routing rules are taken from prodex's provider-routing design
 * (github.com/christiandoxa/prodex, docs/enterprise-governance/0005 and 0006):
 *
 *   1. **Hard eligibility gates first.** An account that is disabled, cooling
 *      down, out of quota, or has no usable key is never selected — and no soft
 *      score can bring it back.
 *   2. **Deterministic score over the eligible set.** Fewest assignments first,
 *      then least recently used, then id. No randomness, so the same state always
 *      produces the same decision and a decision can be reproduced from its log.
 *   3. **Continuation affinity.** A session keeps its account while that account
 *      stays eligible.
 *   4. **Never rotate after commit.** Once a response has begun, a revoked or
 *      ineligible owner yields a refusal the caller can surface; it never
 *      silently switches accounts mid-stream.
 *
 * Everything here is a pure function over a plain JSON document; `now` is always
 * injected.
 */

const { BASE_COOLDOWN_MS, classifyStatus, normalizeQuota, clamp, MAX_KEYS_PER_PROVIDER } = require("./pool");

const MAX_ACCOUNTS = 32;
const MAX_COOLDOWN_MS = 6 * 60 * 60_000;

function nowOr(now) {
  const value = Number(now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function emptyDocument(providerId) {
  return { version: 1, providerId: String(providerId || ""), accounts: [], affinity: {} };
}

function normalizeKey(raw, index) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    id: typeof source.id === "string" && source.id ? source.id : `k${index + 1}`,
    label: typeof source.label === "string" ? source.label.slice(0, 80) : "",
    secret: typeof source.secret === "string" ? source.secret : "",
    enabled: source.enabled !== false,
    cooldownUntil: Number(source.cooldownUntil) > 0 ? Number(source.cooldownUntil) : 0,
    quota: normalizeQuota(source.quota),
  };
}

function normalizeAccount(raw, index) {
  const source = raw && typeof raw === "object" ? raw : {};
  const keys = Array.isArray(source.keys) ? source.keys.slice(0, 50).map(normalizeKey) : [];
  return {
    id: typeof source.id === "string" && source.id ? source.id : `a${index + 1}`,
    label: typeof source.label === "string" ? source.label.slice(0, 80) : "",
    /** Where the credential comes from: a pasted key, or an OAuth login. */
    kind: source.kind === "oauth" ? "oauth" : "key",
    enabled: source.enabled !== false,
    createdAt: Number(source.createdAt) > 0 ? Number(source.createdAt) : 0,
    assignedCount: Math.max(0, Math.floor(Number(source.assignedCount) || 0)),
    lastUsedAt: Number(source.lastUsedAt) > 0 ? Number(source.lastUsedAt) : null,
    cooldownUntil: Number(source.cooldownUntil) > 0 ? Number(source.cooldownUntil) : 0,
    backoffLevel: Math.max(0, Math.floor(Number(source.backoffLevel) || 0)),
    lastOutcome: source.lastOutcome && typeof source.lastOutcome === "object" ? source.lastOutcome : null,
    quota: normalizeQuota(source.quota),
    /** OAuth-specific bookkeeping, kept opaque here. */
    oauth: source.oauth && typeof source.oauth === "object" ? { ...source.oauth } : null,
    keys,
  };
}

function normalizeDocument(raw, providerId) {
  const source = raw && typeof raw === "object" ? raw : {};
  const accounts = Array.isArray(source.accounts)
    ? source.accounts.slice(0, MAX_ACCOUNTS).map(normalizeAccount)
    : [];
  const affinity = {};
  if (source.affinity && typeof source.affinity === "object") {
    const known = new Set(accounts.map((account) => account.id));
    for (const [sessionId, accountId] of Object.entries(source.affinity)) {
      if (sessionId && known.has(accountId)) Object.defineProperty(affinity, sessionId, { value: accountId, enumerable: true, configurable: true, writable: true });
    }
  }
  return { version: 1, providerId: String(source.providerId || providerId || ""), accounts, affinity };
}

/* -------------------------------------------------------------- eligibility */

/** Hard gate: an account is usable only if every condition holds. */
function accountGate(account, now) {
  if (!account || account.enabled === false) return "disabled";
  if (account.cooldownUntil > now) return "cooldown";
  const quota = account.quota || {};
  if (quota.remainingRequests === 0 && quota.resetAt !== null && quota.resetAt > now) return "exhausted";
  const keys = Array.isArray(account.keys) ? account.keys : [];
  if (keys.length === 0) return account.kind === "oauth" ? null : "no_keys";
  const usable = keys.some(
    (key) =>
      key.enabled !== false &&
      key.cooldownUntil <= now &&
      !(key.quota.remainingRequests === 0 && key.quota.resetAt !== null && key.quota.resetAt > now),
  );
  return usable ? null : "no_keys";
}

function isEligible(account, now) {
  return accountGate(account, nowOr(now)) === null;
}

/* ------------------------------------------------------------------ scoring */

/** Lower is better; computed once per candidate so the comparison is total. */
function scoreOf(account) {
  return [account.assignedCount, account.lastUsedAt === null ? 0 : account.lastUsedAt, account.id];
}

function compareScores(left, right) {
  if (left[0] !== right[0]) return left[0] - right[0];
  if (left[1] !== right[1]) return left[1] - right[1];
  return left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0;
}

/* ---------------------------------------------------------------- selection */

/**
 * Pick the account for a request.
 *
 * @param {object} document  accounts document
 * @param {object} options   { now, sessionId, committed }
 * @returns {{account: object|null, pinned: boolean, reason: string, rejected: Array<{id, reason}>}}
 *
 * `committed: true` means the response has already started. In that case an
 * account that became ineligible is *refused*, never replaced — the caller can
 * surface a transport error, but the stream is never switched underneath.
 */
function selectAccount(document, options) {
  const at = nowOr(options && options.now);
  const sessionId = options && typeof options.sessionId === "string" ? options.sessionId : null;
  const committed = Boolean(options && options.committed);

  const rejected = [];
  const eligible = [];
  for (const account of document.accounts) {
    const reason = accountGate(account, at);
    if (reason === null) eligible.push(account);
    else rejected.push({ id: account.id, reason });
  }

  const pinnedId = sessionId && Object.hasOwn(document.affinity, sessionId) ? document.affinity[sessionId] : null;
  if (committed && !pinnedId) return { account: null, pinned: false, reason: "deny_no_midstream_rotate", rejected };
  if (pinnedId && committed) {
    const pinned = document.accounts.find((account) => account.id === pinnedId) || null;
    if (pinned && isEligible(pinned, at)) {
      return { account: pinned, pinned: true, reason: "committed_affinity", rejected };
    }
    return { account: null, pinned: true, reason: "deny_no_midstream_rotate", rejected };
  }

  if (pinnedId) {
    const pinned = eligible.find((account) => account.id === pinnedId);
    if (pinned) return { account: pinned, pinned: true, reason: "affinity", rejected };
  }

  if (eligible.length === 0) {
    return { account: null, pinned: false, reason: "none_eligible", rejected };
  }

  let best = eligible[0];
  let bestScore = scoreOf(best);
  for (const account of eligible.slice(1)) {
    const score = scoreOf(account);
    if (compareScores(score, bestScore) < 0) {
      best = account;
      bestScore = score;
    }
  }
  return {
    account: best,
    pinned: false,
    reason: pinnedId ? "affinity_lost_rescored" : "score",
    rejected,
  };
}

/** Record that `account` served `sessionId`: updates the score and the affinity. */
function noteAssign(document, accountId, sessionId, now) {
  const account = document.accounts.find((entry) => entry.id === String(accountId));
  if (!account) return null;
  const at = nowOr(now);
  account.assignedCount += 1;
  account.lastUsedAt = at;
  if (sessionId) Object.defineProperty(document.affinity, sessionId, { value: account.id, enumerable: true, configurable: true, writable: true });
  return account;
}

/** Release a session's pin, e.g. when the session ends. */
function clearAffinity(document, sessionId) {
  if (!sessionId || !Object.hasOwn(document.affinity, sessionId)) return false;
  delete document.affinity[sessionId];
  return true;
}

/**
 * Record an outcome: bench the account with backoff, or clear the penalty and
 * adopt whatever quota the provider advertised.
 *
 * As in `pool.noteResult`, a `forbidden` (403) answer is recorded and changes
 * nothing else: the probe asks one endpoint for its model list, and a vendor may
 * refuse that to a credential it serves inference for. Benching here would gate a
 * working account on the strength of a model-list refusal.
 */
function noteResult(document, accountId, result, now) {
  const account = document.accounts.find((entry) => entry.id === String(accountId));
  if (!account) return null;
  const at = nowOr(now);
  const source = result && typeof result === "object" ? result : {};
  const status = Number(source.status);
  const ok = source.ok === true;

  account.lastOutcome = {
    at,
    ok,
    status: Number.isFinite(status) ? status : null,
    kind: ok ? "ok" : classifyStatus(status),
    message: typeof source.message === "string" ? source.message.slice(0, 300) : "",
  };
  if (source.quota && typeof source.quota === "object") {
    account.quota = normalizeQuota({ ...account.quota, ...source.quota });
  }
  if (ok) {
    account.backoffLevel = 0;
    account.cooldownUntil = 0;
    return account;
  }
  const kind = classifyStatus(status);
  if (kind === "forbidden") return account;
  const base = BASE_COOLDOWN_MS[kind] || BASE_COOLDOWN_MS.unknown;
  const hinted = Number(source.retryAfterMs);
  account.backoffLevel = Math.min(8, account.backoffLevel + 1);
  const backoff = base * 2 ** (account.backoffLevel - 1);
  const penalty = Math.max(clamp(backoff, 1_000, MAX_COOLDOWN_MS), Number.isFinite(hinted) && hinted > 0 ? hinted : 0);
  account.cooldownUntil = Math.min(Number.MAX_SAFE_INTEGER, at + penalty);
  return account;
}

/* ---------------------------------------------------------------- reporting */

function accountView(document, now) {
  const at = nowOr(now);
  const rows = document.accounts.map((account) => {
    const reason = accountGate(account, at);
    return {
      id: account.id,
      label: account.label,
      kind: account.kind,
      enabled: account.enabled,
      state: reason === null ? "ready" : reason,
      cooldownMs: Math.max(0, account.cooldownUntil - at),
      backoffLevel: account.backoffLevel,
      assignedCount: account.assignedCount,
      lastUsedAt: account.lastUsedAt,
      remainingRequests: account.quota.remainingRequests,
      limitRequests: account.quota.limitRequests,
      keys: account.keys.length,
      keysReady: account.keys.filter((key) => key.enabled !== false && key.cooldownUntil <= at).length,
      lastOutcome: account.lastOutcome,
    };
  });
  const sessions = Object.keys(document.affinity);
  return {
    providerId: document.providerId,
    total: rows.length,
    ready: rows.filter((row) => row.state === "ready").length,
    pinnedSessions: sessions.length,
    accounts: rows,
  };
}

/* ------------------------------------------------------- pool integration */

/**
 * Read a pool as an accounts document.
 *
 * A pool key is one credential with its own cooldown, quota and counters, which is
 * exactly what this module calls an account; so each key becomes an account holding
 * a single key. That mapping is what lets the routing rules above apply unchanged
 * to a plugin whose host only ever hands out one credential per provider row.
 */
function documentFromPool(providerPool) {
  const pool = providerPool && typeof providerPool === "object" ? providerPool : {};
  const keys = Array.isArray(pool.keys) ? pool.keys : [];
  const document = emptyDocument(pool.providerId);
  document.accounts = keys.slice(0, MAX_KEYS_PER_PROVIDER).map((key, index) => ({
    id: String(key.id || `k${index + 1}`),
    label: String(key.label || ""),
    kind: "key",
    enabled: key.enabled !== false,
    createdAt: Number(key.createdAt) > 0 ? Number(key.createdAt) : 0,
    assignedCount: Math.max(0, Math.floor(Number(key.assignedCount) || 0)),
    lastUsedAt: Number(key.lastUsedAt) > 0 ? Number(key.lastUsedAt) : null,
    cooldownUntil: Number(key.cooldownUntil) > 0 ? Number(key.cooldownUntil) : 0,
    backoffLevel: Math.max(0, Math.floor(Number(key.backoffLevel) || 0)),
    lastOutcome: key.lastOutcome && typeof key.lastOutcome === "object" ? key.lastOutcome : null,
    quota: normalizeQuota(key.quota),
    oauth: null,
    keys: [{ ...key }],
  }));
  const affinity = pool.affinity && typeof pool.affinity === "object" ? pool.affinity : {};
  const known = new Set(document.accounts.map((account) => account.id));
  document.affinity = Object.fromEntries(Object.entries(affinity).filter(([sessionId, accountId]) => sessionId && known.has(accountId)));
  return document;
}

/**
 * Decide which key serves a request.
 *
 * The pool's own strategy still chooses among healthy keys; this layer adds the two
 * rules a strategy cannot express:
 *
 *   · a session that already has a key keeps it while that key stays eligible;
 *   · once a response has started, an ineligible pin is a refusal, never a reason to
 *     rotate underneath the caller.
 *
 * Returns { keyId, reason, pinned } — keyId is null only for the refusal.
 */
function routeSession(providerPool, options) {
  const at = nowOr(options && options.now);
  const sessionId = options && typeof options.sessionId === "string" && options.sessionId ? options.sessionId : null;
  const committed = Boolean(options && options.committed);
  const document = documentFromPool(providerPool);

  if (!sessionId) return { keyId: null, reason: committed ? "deny_no_midstream_rotate" : "no_session", pinned: false };

  const pinnedId = Object.hasOwn(document.affinity, sessionId) ? document.affinity[sessionId] : null;
  if (!pinnedId) return { keyId: null, reason: committed ? "deny_no_midstream_rotate" : "no_affinity", pinned: false };

  const pinned = document.accounts.find((account) => account.id === pinnedId) || null;
  if (pinned && isEligible(pinned, at)) return { keyId: pinnedId, reason: "affinity", pinned: true };

  return {
    keyId: null,
    reason: committed ? "deny_no_midstream_rotate" : "affinity_lost",
    pinned: true,
  };
}

/** Pin a session to the key that served it, keeping the map bounded. */
function pinSession(providerPool, sessionId, keyId, limit = 64) {
  if (!sessionId || !keyId) return false;
  const pool = providerPool && typeof providerPool === "object" ? providerPool : null;
  if (!pool) return false;
  if (!pool.affinity || typeof pool.affinity !== "object") pool.affinity = {};
  const entries = Object.entries(pool.affinity).filter(([session]) => session !== sessionId);
  entries.push([sessionId, keyId]);
  pool.affinity = Object.fromEntries(entries.slice(-Math.max(1, Math.min(64, Number.isSafeInteger(limit) ? limit : 64))));
  return true;
}

module.exports = {
  MAX_ACCOUNTS,
  emptyDocument,
  normalizeAccount,
  normalizeDocument,
  accountGate,
  isEligible,
  scoreOf,
  selectAccount,
  noteAssign,
  clearAffinity,
  noteResult,
  accountView,
  documentFromPool,
  routeSession,
  pinSession,
};
