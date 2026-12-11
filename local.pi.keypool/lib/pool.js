"use strict";

/**
 * Key-pool rotation engine.
 *
 * Everything in this file is a pure function over a plain JSON object: no
 * clock, no network, no filesystem. `now` is always injected so the rules can
 * be tested against fixed timestamps instead of the wall clock. The one import
 * is `node:crypto`, used to hash a secret into its display identity.
 *
 * A pool holds the keys for one upstream provider and the bookkeeping needed to
 * pick the next one:
 *
 *   { version, providerId, strategy, cursor, keys: [...] }
 *
 * Per key:
 *
 *   {
 *     id, label, secret, weight, enabled, createdAt,
 *     assignedCount, lastAssignedAt, lastUsedAt,
 *     cooldownUntil, backoffLevel, lastOutcome,
 *     quota: { limitRequests, remainingRequests, resetAt,
 *              limitTokens, remainingTokens }
 *   }
 */

const crypto = require("node:crypto");
const STRATEGIES = ["round_robin", "least_recently_used", "least_used", "weighted"];

const MAX_KEYS_PER_PROVIDER = 50;
const MIN_SECRET_LENGTH = 8;

/** How many sessions may keep a pinned key before the oldest pin is dropped. */
const MAX_AFFINITY_SESSIONS = 64;
const MAX_SECRET_LENGTH = 8192;
const MAX_LABEL_LENGTH = 80;
const DEFAULT_WEIGHT = 1;
const MAX_WEIGHT = 100;

/** Cold-start cooldowns per failure class, before backoff is applied. */
const BASE_COOLDOWN_MS = {
  rate_limit: 60_000,
  auth: 15 * 60_000,
  quota: 60 * 60_000,
  server: 10_000,
  network: 15_000,
  unknown: 30_000,
};

const MAX_COOLDOWN_MS = 6 * 60 * 60_000;

/**
 * The longest cooldown a *server-supplied* window may impose.
 *
 * `MAX_COOLDOWN_MS` is this plugin's own guess about how long a failure should bench a
 * key, and a provider that answers "retry in ten hours" knows better than the guess
 * does: truncating the header at six hours handed the same throttled key back to the
 * host long before the provider would serve it. The header is therefore honoured as
 * given up to this safety ceiling. Beyond a week it is not a window an operator can
 * plan around — a year, or a millisecond timestamp that overflowed into a huge number
 * — so the documented six-hour maximum applies instead of an unusable value.
 */
const MAX_ADVERTISED_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

/** The largest timestamp an ECMAScript `Date` can represent (ECMA-262 20.4.1.1). */
const MAX_DATE_MS = 8.64e15;

/**
 * How often a key that has never been probed, or whose probe is older than
 * `staleAfterMs`, is re-probed. Probes cost one cheap GET per key.
 */
const PROBE_STALE_MS = 10 * 60_000;
const PROBE_MIN_INTERVAL_MS = 30_000;

/* ------------------------------------------------------------------ helpers */

function nowOr(now) {
  const value = Number(now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

function emptyPool(providerId) {
  return {
    version: 1,
    providerId: String(providerId || ""),
    strategy: "round_robin",
    cursor: null,
    // Ids are never reused: a removed key's id may still appear in the host's
    // provider row or in an open panel, and recycling it would silently point
    // that stale reference at a different key.
    nextId: 1,
    keys: [],
  };
}

/**
 * The display identity of one secret. Not one character of the secret appears in
 * the result.
 *
 * This used to keep three leading and four trailing characters (`sk-********mnop`),
 * which meant every status row, every panel payload and every agent tool result
 * carried seven characters of every key — and a mask that still discloses is not a
 * mask. A digest is the only form that is both useful and non-disclosing: it is
 * stable (a row keeps its identity across polls, and two keys of a pool never look
 * alike) and it cannot be reversed, because sha256 is preimage-resistant and the
 * first six hex characters — 24 bits — are all that ever leaves this function.
 *
 * The prefix says what the value is, so a row reading `sha256:1a2b3c` is not
 * mistaken for a key or for a star run of a known width.
 */
function maskSecret(secret) {
  const value = String(secret ?? "");
  if (!value) return "";
  const digest = crypto.createHash("sha256").update(value, "utf8").digest("hex");
  return `sha256:${digest.slice(0, 6)}`;
}

function emptyQuota() {
  return {
    limitRequests: null,
    remainingRequests: null,
    resetAt: null,
    limitTokens: null,
    remainingTokens: null,
  };
}

function normalizeQuota(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  // Absent is not zero: Number(null) === 0, which would invent an empty budget for a
  // key nobody has probed yet.
  const num = (value) =>
    value === null || value === undefined || value === ""
      ? null
      : Number.isFinite(Number(value)) && Number(value) >= 0
        ? Number(value)
        : null;
  return {
    limitRequests: num(source.limitRequests),
    remainingRequests: num(source.remainingRequests),
    resetAt: num(source.resetAt),
    limitTokens: num(source.limitTokens),
    remainingTokens: num(source.remainingTokens),
  };
}

/* ------------------------------------------------------------- pool shaping */

function normalizeKey(raw, index) {
  const source = raw && typeof raw === "object" ? raw : {};
  const createdAt = Number(source.createdAt);
  return {
    id: typeof source.id === "string" && source.id ? source.id : `k${index + 1}`,
    label: typeof source.label === "string" ? source.label.slice(0, MAX_LABEL_LENGTH) : "",
    secret: typeof source.secret === "string" ? source.secret : "",
    weight: Number.isFinite(Number(source.weight))
      ? clamp(Math.round(Number(source.weight)), 1, MAX_WEIGHT)
      : DEFAULT_WEIGHT,
    enabled: source.enabled !== false,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0,
    assignedCount: Math.max(0, Math.floor(Number(source.assignedCount) || 0)),
    lastAssignedAt: Number(source.lastAssignedAt) > 0 ? Number(source.lastAssignedAt) : null,
    lastUsedAt: Number(source.lastUsedAt) > 0 ? Number(source.lastUsedAt) : null,
    cooldownUntil: Number(source.cooldownUntil) > 0 ? Number(source.cooldownUntil) : 0,
    backoffLevel: Math.max(0, Math.floor(Number(source.backoffLevel) || 0)),
    lastOutcome: source.lastOutcome && typeof source.lastOutcome === "object" ? source.lastOutcome : null,
    quota: normalizeQuota(source.quota),
  };
}

/** Coerce anything read off disk into a shape the engine can trust. */
/**
 * Keep only affinity entries that still point at a surviving key, bounded so a
 * long-lived pool file cannot grow without limit.
 */
function normalizeAffinity(raw, keys) {
  if (!raw || typeof raw !== "object") return {};
  const known = new Set(keys.map((key) => key.id));
  const entries = Object.entries(raw).filter(([session, keyId]) => typeof session === "string" && session && known.has(keyId));
  // Newest last: keep the tail when trimming.
  return Object.fromEntries(entries.slice(-MAX_AFFINITY_SESSIONS));
}

function normalizePool(raw, providerId) {
  const source = raw && typeof raw === "object" ? raw : {};
  const keys = Array.isArray(source.keys) ? source.keys.slice(0, MAX_KEYS_PER_PROVIDER) : [];
  const strategy = STRATEGIES.includes(source.strategy) ? source.strategy : "round_robin";
  const normalised = keys.map(normalizeKey);
  // The id counter survives removals; recover it from the stored value, or from
  // the highest surviving id for a pool written before the counter existed.
  let highest = 1;
  for (const key of normalised) {
    const match = /^k(\d+)$/.exec(key.id);
    if (match) highest = Math.max(highest, Number(match[1]) + 1);
  }
  const stored = Number(source.nextId);
  const nextId = Number.isFinite(stored) && stored > 0 ? Math.max(Math.floor(stored), highest) : highest;
  return {
    version: 1,
    providerId: String(source.providerId || providerId || ""),
    strategy,
    cursor: typeof source.cursor === "string" && source.cursor ? source.cursor : null,
    nextId,
    // sessionId → keyId, so a conversation keeps its key across restarts.
    affinity: normalizeAffinity(source.affinity, normalised),
    // Receipts are committed with destination keys and survive restarts. Store
    // validation rejects malformed or oversized receipt arrays before this path.
    ...(Array.isArray(source.migrationReceipts) && source.migrationReceipts.length ? { migrationReceipts: source.migrationReceipts.map(r => ({ source: r.source, fingerprint: r.fingerprint })) } : {}),
    keys: normalised,
  };
}

function nextKeyId(pool) {
  const stored = Number(pool.nextId);
  if (Number.isFinite(stored) && stored > 0) return `k${Math.floor(stored)}`;
  let highest = 0;
  for (const key of pool.keys) {
    const match = /^k(\d+)$/.exec(key.id);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `k${highest + 1}`;
}

/** Most keys one paste may carry; the pool caps at 50 anyway. */
const MAX_BATCH_KEYS = 50;

/**
 * Split a pasted batch into individual keys.
 *
 * One key per line is the obvious format, but a comma-separated list is what
 * people copy out of a spreadsheet or a chat message, so both are accepted —
 * plus semicolons, because that is what a Windows clipboard run often produces.
 * Any run of whitespace separates too: a valid API key is a single token, so a
 * space inside one is always a paste artefact, never part of the credential.
 *
 * Duplicates inside the batch are dropped and counted, so the caller can report
 * "4 added, 1 ignored (repeated)". Duplicates against the pool are left to
 * `addKey`, which produces the better message.
 *
 * @returns {{secrets: string[], duplicates: number, truncated: boolean}}
 */
function parseKeyBatch(text) {
  const raw = typeof text === "string" ? text : "";
  const secrets = [];
  const seen = new Set();
  let duplicates = 0;
  let truncated = false;
  for (const piece of raw.split(/[\s,;]+/)) {
    const secret = piece.trim();
    if (!secret) continue;
    if (seen.has(secret)) {
      duplicates += 1;
      continue;
    }
    if (secrets.length >= MAX_BATCH_KEYS) {
      truncated = true;
      break;
    }
    seen.add(secret);
    secrets.push(secret);
  }
  return { secrets, duplicates, truncated };
}

/**
 * Validate and append a key. Throws a plain Error with a message meant for the
 * UI: the panel shows it verbatim next to the form.
 */
function addKey(pool, input, now) {
  const source = input && typeof input === "object" ? input : {};
  const secret = typeof source.secret === "string" ? source.secret.trim() : "";
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`A key must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  if (secret.length > MAX_SECRET_LENGTH) {
    throw new Error(`A key must be at most ${MAX_SECRET_LENGTH} characters.`);
  }
  if (pool.keys.length >= MAX_KEYS_PER_PROVIDER) {
    throw new Error(`This provider already holds ${MAX_KEYS_PER_PROVIDER} keys.`);
  }
  const duplicate = pool.keys.find((key) => key.secret === secret);
  if (duplicate) {
    throw new Error(`That key is already in the pool as "${duplicate.label || duplicate.id}".`);
  }
  const label = typeof source.label === "string" ? source.label.trim().slice(0, MAX_LABEL_LENGTH) : "";
  const key = normalizeKey(
    {
      id: nextKeyId(pool),
      label: label || `key ${pool.keys.length + 1}`,
      secret,
      weight: source.weight,
      enabled: source.enabled !== false,
      createdAt: nowOr(now),
    },
    0,
  );
  pool.keys.push(key);
  const numeric = Number(String(key.id).slice(1));
  if (Number.isFinite(numeric)) {
    pool.nextId = Math.max(Number(pool.nextId) || 1, numeric + 1);
  }
  return key;
}

function findKey(pool, keyId) {
  return pool.keys.find((key) => key.id === String(keyId)) || null;
}

function clearKeyAffinity(pool, keyId) {
  pool.affinity = Object.fromEntries(Object.entries(pool.affinity || {}).filter(([, id]) => id !== keyId));
}

/** Move a credential without making a currently throttled or disabled key eligible.
 * A duplicate may be encountered again after a crash between destination save and
 * source removal. Merge conservatively and idempotently; never transfer session pins.
 */
function adoptKey(pool, source, now) {
  const at = nowOr(now);
  const old = normalizeKey(source, 0);
  let key = pool.keys.find(entry => entry.secret === old.secret);
  const added = !key;
  if (!key) key = addKey(pool, old, at);
  const before = JSON.stringify(key);
  const previous = normalizeKey(key, 0);
  const newest = added || Number(old.lastOutcome?.at || 0) > Number(previous.lastOutcome?.at || 0) ? old : previous;
  const last = (a, b) => Math.max(a || 0, b || 0) || null;
  const activeReset = entry => quotaExhausted(entry, at) ? entry.quota.resetAt : 0;
  key.enabled = previous.enabled && old.enabled;
  key.createdAt = added ? old.createdAt || key.createdAt : Math.min(old.createdAt || key.createdAt, key.createdAt || old.createdAt);
  key.assignedCount = Math.max(previous.assignedCount, old.assignedCount);
  key.lastAssignedAt = last(previous.lastAssignedAt, old.lastAssignedAt);
  key.lastUsedAt = last(previous.lastUsedAt, old.lastUsedAt);
  key.cooldownUntil = Math.max(previous.cooldownUntil, old.cooldownUntil, activeReset(previous), activeReset(old));
  key.backoffLevel = Math.max(previous.backoffLevel, old.backoffLevel);
  key.lastOutcome = newest.lastOutcome;
  key.quota = normalizeQuota(newest.quota);
  const exhaustedUntil = Math.max(activeReset(previous), activeReset(old));
  if (exhaustedUntil > at) {
    key.quota.remainingRequests = 0;
    key.quota.resetAt = exhaustedUntil;
  }
  return { added, changed: added || before !== JSON.stringify(key) };
}

function updateKey(pool, keyId, patch, now) {
  const key = findKey(pool, keyId);
  if (!key) throw new Error(`Unknown key: ${keyId}`);
  const source = patch && typeof patch === "object" ? patch : {};
  if (typeof source.label === "string") key.label = source.label.trim().slice(0, MAX_LABEL_LENGTH);
  if (typeof source.secret === "string" && source.secret.trim()) {
    const replacement = source.secret.trim();
    if (replacement.length < MIN_SECRET_LENGTH) {
      throw new Error(`A key needs at least ${MIN_SECRET_LENGTH} characters.`);
    }
    if (replacement.length > MAX_SECRET_LENGTH) throw new Error("That key is too long.");
    if (replacement !== key.secret) {
      if (pool.keys.some(entry => entry.id !== key.id && entry.secret === replacement)) throw new Error("That key is already in the pool.");
      key.secret = replacement;
      // The old penalty and session pins described a different credential.
      clearKeyAffinity(pool, key.id);
      key.cooldownUntil = 0;
      key.backoffLevel = 0;
      key.lastOutcome = null;
      key.quota = emptyQuota();
    }
  }
  if (Number.isFinite(Number(source.weight))) {
    key.weight = clamp(Math.round(Number(source.weight)), 1, MAX_WEIGHT);
  }
  if (typeof source.enabled === "boolean") {
    key.enabled = source.enabled;
    // Re-enabling is an explicit operator decision: clear the penalty so the
    // key actually gets tried again instead of sitting out its old cooldown.
    if (source.enabled) {
      key.cooldownUntil = 0;
      key.backoffLevel = 0;
    }
  }
  if (source.resetCooldown === true) {
    key.cooldownUntil = 0;
    key.backoffLevel = 0;
    key.lastOutcome = null;
  }
  if (source.resetCounters === true) {
    key.assignedCount = 0;
    key.lastAssignedAt = null;
    key.lastUsedAt = null;
    key.quota = emptyQuota();
  }
  key.updatedAt = nowOr(now);
  return key;
}

function removeKey(pool, keyId) {
  const index = pool.keys.findIndex((key) => key.id === String(keyId));
  if (index === -1) throw new Error(`Unknown key: ${keyId}`);
  const [removed] = pool.keys.splice(index, 1);
  if (pool.cursor === removed.id) pool.cursor = null;
  clearKeyAffinity(pool, removed.id);
  return removed;
}

/* -------------------------------------------------------------- eligibility */

function quotaExhausted(key, now) {
  const quota = key.quota;
  if (quota.remainingRequests === null || quota.remainingRequests > 0) return false;
  // A zero remaining count without a reset time is not actionable; treat it as
  // informational instead of permanently benching the key.
  if (quota.resetAt === null) return false;
  return quota.resetAt > now;
}

function isCoolingDown(key, now) {
  return key.cooldownUntil > now;
}

function isEligible(key, now) {
  return key.enabled && !isCoolingDown(key, now) && !quotaExhausted(key, now);
}
/**
 * When a benched key can serve again, as one timestamp.
 *
 * A key is benched while *either* gate holds — a cooldown, or a quota reset in the
 * future — so it recovers when the later of the two has passed. The degraded pick
 * in `selectKey` and the "next recovery" in `recoveryOutlook` both need this, and
 * they used to disagree: the pick sorted on `cooldownUntil` alone, so a key cooling
 * for a minute while out of budget until tomorrow was presented as the soonest to
 * recover, and the refusal that quoted the outlook named a different deadline than
 * the key on the card.
 */
function recoveryDeadline(key, now) {
  const cooling = isCoolingDown(key, now) ? Number(key.cooldownUntil) || 0 : 0;
  const overBudget = quotaExhausted(key, now) ? Number(key.quota.resetAt) || 0 : 0;
  return Math.max(cooling, overBudget);
}

/* ---------------------------------------------------------------- selection */

function scoreLeastRecentlyUsed(key) {
  return key.lastUsedAt === null ? -1 : key.lastUsedAt;
}

function scoreLeastUsed(key) {
  return key.assignedCount;
}

/**
 * Key ids are `<prefix><number>`, so they must compare as numbers.
 *
 * A plain string compare put `k1, k10, k11, …` in front of `k2`, which made a
 * 50-key pool look like it was cycling in scrambled order even though every key
 * still got its turn. Same-numbered ids from different prefixes keep a stable
 * string order, and an id without a numeric suffix still compares as text.
 */
function compareKeyIds(left, right) {
  const a = /^([a-zA-Z]*)(\d+)$/.exec(String(left ?? ""));
  const b = /^([a-zA-Z]*)(\d+)$/.exec(String(right ?? ""));
  if (a && b) {
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    const leftNumber = Number(a[2]);
    const rightNumber = Number(b[2]);
    if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
    return 0;
  }
  const leftText = String(left ?? "");
  const rightText = String(right ?? "");
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function pickRoundRobin(pool, candidates) {
  const ordered = [...candidates].sort(
    (left, right) => left.createdAt - right.createdAt || compareKeyIds(left.id, right.id),
  );
  if (!pool.cursor) return ordered[0];
  const index = ordered.findIndex((key) => key.id === pool.cursor);
  if (index !== -1) return ordered[(index + 1) % ordered.length];
  // The cursor exists but is not eligible (benched, out of budget, disabled or
  // removed). Resuming at `ordered[0]` restarted the rotation from the top every
  // time a key in the middle was benched, so the first keys were served again and
  // again while the later ones waited. Resume after the cursor's place in the full
  // rotation instead, and wrap only when nothing sorts after it.
  const rotation = [...pool.keys].sort(
    (left, right) => left.createdAt - right.createdAt || compareKeyIds(left.id, right.id),
  );
  const cursorIndex = rotation.findIndex((key) => key.id === pool.cursor);
  if (cursorIndex === -1) return ordered[0];
  const eligibleIds = new Set(ordered.map((key) => key.id));
  const next = rotation.slice(cursorIndex + 1).find((key) => eligibleIds.has(key.id));
  return next || ordered[0];
}

function pickLowestScore(candidates, score) {
  let best = candidates[0];
  let bestScore = score(best);
  for (const key of candidates.slice(1)) {
    const value = score(key);
    if (value !== bestScore) {
      if (value < bestScore) {
        best = key;
        bestScore = value;
      }
      continue;
    }
    // Stable tie-break so the same pool always resolves the same way.
    if (key.id < best.id) best = key;
  }
  return best;
}

function pickWeighted(candidates, random) {
  const total = candidates.reduce((sum, key) => sum + key.weight, 0);
  if (total <= 0) return candidates[0];
  let ticket = random() * total;
  for (const key of candidates) {
    ticket -= key.weight;
    if (ticket <= 0) return key;
  }
  return candidates[candidates.length - 1];
}

/**
 * Choose the key the next request should use.
 *
 * Returns `{ key, degraded, reason }`. `key` is null only when the provider has
 * no enabled key at all. When every enabled key is benched the pool returns the
 * one that recovers soonest and flags `degraded`: refusing to hand back a key
 * would turn a recoverable 429 into a hard authentication failure, and this
 * plugin's own probe may simply be wrong.
 */
function selectKey(pool, now, options) {
  const at = nowOr(now);
  const settings = options && typeof options === "object" ? options : {};
  const random = typeof settings.random === "function" ? settings.random : Math.random;

  const enabled = pool.keys.filter((key) => key.enabled);
  if (enabled.length === 0) return { key: null, degraded: false, reason: "no_keys" };

  const eligible = enabled.filter((key) => isEligible(key, at));
  if (eligible.length === 0) {
    // Same deadline as `recoveryOutlook`: when every gate counts, a key that is
    // merely cooling is not "the soonest to recover" while another is out of
    // budget until tomorrow.
    const soonest = [...enabled].sort(
      (left, right) => recoveryDeadline(left, at) - recoveryDeadline(right, at) || left.id.localeCompare(right.id),
    )[0];
    return { key: soonest, degraded: true, reason: "all_benched" };
  }

  let chosen;
  switch (pool.strategy) {
    case "least_recently_used":
      chosen = pickLowestScore(eligible, scoreLeastRecentlyUsed);
      break;
    case "least_used":
      chosen = pickLowestScore(eligible, scoreLeastUsed);
      break;
    case "weighted":
      chosen = pickWeighted(eligible, random);
      break;
    case "round_robin":
    default:
      chosen = pickRoundRobin(pool, eligible);
      break;
  }
  const reason = eligible.length === 1 ? "only_eligible" : pool.strategy;
  return { key: chosen, degraded: false, reason };
}

/** Record that `key` was handed to the host for one request. */
function noteAssign(pool, keyId, now) {
  const key = findKey(pool, keyId);
  if (!key) return null;
  const at = nowOr(now);
  key.assignedCount += 1;
  key.lastAssignedAt = at;
  key.lastUsedAt = at;
  if (pool.strategy === "round_robin") pool.cursor = key.id;
  return key;
}

/* ------------------------------------------------------- outcome accounting */

/**
 * What a probe status says about the *key*.
 *
 * `auth` is the only class that accuses the credential, and only a 401 produces
 * it: "the provider does not accept this key".
 *
 * `forbidden` (403) is a separate answer, and the distinction is the whole point.
 * The probe is `GET {baseUrl}/models`, and a vendor that gates its model list —
 * NVIDIA answers 403 there for keys that still serve inference — is answering
 * about the endpoint, not about the credential. Filing 403 under `auth` benched
 * working keys for fifteen minutes with exponential backoff and painted them dead,
 * which the panel renders as "Rejected" (renderer/panel.js:492), so a pool of
 * good NVIDIA keys emptied itself on its own probe. A forbidden answer is
 * recorded and imposes no penalty: the host owns the real request.
 */
function classifyStatus(status) {
  const code = Number(status);
  if (!Number.isFinite(code) || code <= 0) return "network";
  if (code === 429) return "rate_limit";
  // lib/probe.js remaps an `insufficient_quota` 429 to 402 precisely so it lands in
  // the quota class. Without this the remap fell into `unknown`, and an
  // out-of-credit key was benched for 30s instead of the documented hour.
  if (code === 402) return "quota";
  if (code === 401) return "auth";
  if (code === 403) return "forbidden";
  if (code >= 500) return "server";
  return "unknown";
}

/**
 * Record the outcome of a probe (or an operator-reported failure) against a
 * key: extend its cooldown with exponential backoff, or clear the penalty on
 * success and adopt whatever quota the response advertised.
 *
 * One exception, and it is load-bearing: a `forbidden` answer (403) is recorded
 * without imposing any penalty. The probe is a model-list request, and a vendor
 * may refuse that to a credential it will happily serve inference for (NVIDIA
 * does). Benching the key there takes a working key out of rotation, which is
 * strictly worse than leaving the operator to see the host's own 403 in a real
 * request. Any cooldown the key already carries stays exactly as it was.
 */
function noteResult(pool, keyId, result, now) {
  const key = findKey(pool, keyId);
  if (!key) throw new Error(`Unknown key: ${keyId}`);
  const at = nowOr(now);
  const source = result && typeof result === "object" ? result : {};
  const status = Number(source.status);
  const ok = source.ok === true;

  key.lastOutcome = {
    at,
    ok,
    status: Number.isFinite(status) ? status : null,
    kind: ok ? "ok" : classifyStatus(status),
    message: typeof source.message === "string" ? source.message.slice(0, 300) : "",
  };

  if (source.quota && typeof source.quota === "object") {
    key.quota = normalizeQuota({ ...key.quota, ...source.quota });
  }

  if (ok) {
    key.backoffLevel = 0;
    key.cooldownUntil = 0;
    return key;
  }

  const kind = classifyStatus(status);
  if (kind === "forbidden") {
    // Recorded above; no cooldown, no backoff, still in rotation.
    if (source.disable === true) key.enabled = false;
    return key;
  }
  const base = BASE_COOLDOWN_MS[kind] || BASE_COOLDOWN_MS.unknown;
  const hinted = Number(source.retryAfterMs);
  key.backoffLevel = Math.min(8, key.backoffLevel + 1);
  // The advertised retry window wins over the local guess — including when it is
  // longer than the six-hour backoff ceiling, which is this plugin's guess and not
  // the provider's — but the floor still applies, so a server that keeps saying
  // "retry in 1s" cannot pin the pool into a hot retry loop. Only a header beyond
  // the safety ceiling (see `MAX_ADVERTISED_COOLDOWN_MS`) is treated as unusable
  // input and falls back to the documented maximum.
  const backoff = base * 2 ** (key.backoffLevel - 1);
  const advertised = !Number.isFinite(hinted) || hinted <= 0
    ? 0
    : hinted > MAX_ADVERTISED_COOLDOWN_MS
      ? MAX_COOLDOWN_MS
      : Math.max(hinted, 1_000);
  const penalty = Math.max(clamp(backoff, 1_000, MAX_COOLDOWN_MS), advertised);
  key.cooldownUntil = Math.min(Number.MAX_SAFE_INTEGER, at + penalty);
  if (kind === "auth") {
    // An auth failure will not heal by waiting a few seconds: hold it until an
    // operator re-probes or re-enables the key.
    key.cooldownUntil = Math.min(Number.MAX_SAFE_INTEGER, at + Math.max(penalty, BASE_COOLDOWN_MS.auth));
  }
  if (source.disable === true) key.enabled = false;
  return key;
}

/* ---------------------------------------------------------------- reporting */

/**
 * Statuses that mean the credential itself was refused, not merely throttled.
 * A 403 is deliberately absent: it says the key may not use *this endpoint*, and
 * the rest of the pool's traffic is the host's business.
 */
const DEAD_STATUSES = new Set([401]);

/**
 * Traffic-light health for one key, which is what the panel and the dock paint.
 *
 *   ok       — the key can serve a request right now
 *   cooldown — temporarily benched (429 / quota / backoff); it recovers on its own
 *   dead     — the provider refused the credential (401), or the operator turned it
 *              off; it will not recover without a new key or a manual re-enable
 *
 * `dead` is what the panel renders as the red "Rejected" badge
 * (renderer/panel.js:492), so only a refused credential may produce it.
 */
function keyHealth(key, state, now) {
  if (!key || key.enabled === false) return "dead";
  const status = key.lastOutcome && Number(key.lastOutcome.status);
  if (Number.isFinite(status) && DEAD_STATUSES.has(status)) return "dead";
  if (state === "cooldown" || state === "exhausted") return "cooldown";
  return "ok";
}

/**
 * The read model for the panel and the agent tool. `masked` is a digest of the
 * secret (see `maskSecret`), never a slice of it, so nothing here can leak key
 * material — not even a prefix or a suffix.
 */
function poolView(pool, now) {
  const at = nowOr(now);
  const rows = pool.keys.map((key) => {
    const state = !key.enabled
      ? "disabled"
      : isCoolingDown(key, at)
        ? "cooldown"
        : quotaExhausted(key, at)
          ? "exhausted"
          : "ready";
    return {
      id: key.id,
      label: key.label,
      masked: maskSecret(key.secret),
      weight: key.weight,
      enabled: key.enabled,
      state,
      health: keyHealth(key, state, at),
      cooldownMs: Math.max(0, key.cooldownUntil - at),
      cooldownUntil: key.cooldownUntil || null,
      backoffLevel: key.backoffLevel,
      assignedCount: key.assignedCount,
      lastUsedAt: key.lastUsedAt,
      lastOutcome: key.lastOutcome,
      quota: { ...key.quota },
      remainingShare:
        key.quota.limitRequests && key.quota.remainingRequests !== null
          ? Math.round((key.quota.remainingRequests / key.quota.limitRequests) * 100)
          : null,
    };
  });

  const ready = rows.filter((row) => row.state === "ready").length;
  const nextRecoveryAt = rows
    .filter((row) => row.state === "cooldown" || row.state === "exhausted")
    .reduce((soonest, row) => {
      const candidate = row.quota.resetAt && row.state === "exhausted" ? row.quota.resetAt : row.cooldownUntil;
      if (!candidate) return soonest;
      return soonest === null ? candidate : Math.min(soonest, candidate);
    }, null);

  const health = {
    ok: rows.filter((row) => row.health === "ok").length,
    cooldown: rows.filter((row) => row.health === "cooldown").length,
    dead: rows.filter((row) => row.health === "dead").length,
  };

  return {
    providerId: pool.providerId,
    strategy: pool.strategy,
    total: rows.length,
    ready,
    benched: rows.length - ready,
    health,
    nextRecoveryAt,
    keys: rows,
  };
}

/**
 * A timestamp an operator can act on, or null when the header was not a time.
 *
 * A provider reset header is not trusted input. `1e20` is finite and positive, so
 * `normalizeQuota` keeps it, and `new Date(1e20).toISOString()` throws a RangeError —
 * which turned a quota refusal into a crash inside the credential hook. A value
 * outside the range a `Date` can represent is a header this plugin cannot use, so it
 * is reported as unusable instead of formatted.
 */
function formatTimestamp(value) {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0 || stamp > MAX_DATE_MS) return null;
  return new Date(stamp).toISOString();
}

/**
 * What the pool can promise about recovery, across every enabled key.
 *
 * `selectKey` hands back one degraded key — for a pool whose keys are all benched
 * that is the key with the shortest distance to its own deadline, which says nothing
 * about the rest. A refusal that quoted only that key claimed "every enabled key is
 * out of request budget" while another key still had budget and recovered within
 * minutes. So the counts and the deadline are computed over the whole enabled set: a
 * key is benched while either gate holds, and it only becomes usable when both have
 * cleared, which makes its recovery the later of the two.
 *
 * @returns {{enabled: number, exhausted: number, cooling: number, allExhausted: boolean, nextAt: number|null}}
 */
function recoveryOutlook(pool, now) {
  const at = nowOr(now);
  const enabled = pool.keys.filter((key) => key.enabled);
  let exhausted = 0;
  let cooling = 0;
  let nextAt = null;
  for (const key of enabled) {
    const overBudget = quotaExhausted(key, at);
    const benched = isCoolingDown(key, at);
    if (!overBudget && !benched) continue;
    if (overBudget) exhausted += 1;
    if (benched) cooling += 1;
    // The same function the degraded pick sorts on, so the deadline the refusal
    // quotes is the deadline that key was chosen by.
    const candidate = recoveryDeadline(key, at);
    if (candidate > at) nextAt = nextAt === null ? candidate : Math.min(nextAt, candidate);
  }
  return {
    enabled: enabled.length,
    exhausted,
    cooling,
    allExhausted: enabled.length > 0 && exhausted === enabled.length,
    nextAt,
  };
}

function isStrategy(value) {
  return STRATEGIES.includes(value);
}

module.exports = {
  STRATEGIES,
  BASE_COOLDOWN_MS,
  MAX_KEYS_PER_PROVIDER,
  MAX_COOLDOWN_MS,
  PROBE_STALE_MS,
  PROBE_MIN_INTERVAL_MS,
  MIN_SECRET_LENGTH,
  MAX_SECRET_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_WEIGHT,
  DEFAULT_WEIGHT,
  emptyPool,
  emptyQuota,
  normalizePool,
  normalizeKey,
  normalizeQuota,
  recoveryDeadline,
  addKey,
  adoptKey,
  parseKeyBatch,
  MAX_BATCH_KEYS,
  updateKey,
  removeKey,
  findKey,
  maskSecret,
  compareKeyIds,
  isEligible,
  isCoolingDown,
  quotaExhausted,
  selectKey,
  noteAssign,
  noteResult,
  classifyStatus,
  keyHealth,
  poolView,
  recoveryOutlook,
  formatTimestamp,
  MAX_DATE_MS,
  isStrategy,
  clamp,
};
